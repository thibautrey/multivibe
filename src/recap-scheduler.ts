/**
 * Shared scheduler for the recurring member emails.
 *
 * The weekly recap, the annual review and the monthly subscription offer share
 * one behaviour: a quarter-hour tick, delivery only inside a catch-up window
 * around a fixed send instant, a single in-flight run, a per-period completion
 * marker and an hourly backoff after a delivery failure. Keeping it here means
 * the schedules cannot drift apart, and the rules are unit-tested instead of
 * living inline in `server.ts`.
 */
export type RecapRunOutcome = {
  sent: number;
  failed: number;
  /**
   * `not_configured` means the relay is disabled or incomplete: the period is
   * not remembered, so a later tick retries once the mailbox works.
   * `no_plans` means the instance has nothing to offer yet: the period stays
   * open so publishing a plan later in the catch-up window still sends.
   */
  skipped?: "not_configured" | "no_plans";
};

/**
 * Whether the run may start now.
 *
 * `defer` leaves the period open and retries on the next tick, which is how a
 * background analytics index catches up without an error.
 */
export type RecapReadiness = "ready" | "defer" | "unavailable";

export type RecapSchedulerOptions<S> = {
  /** Human label used in logs, for example "Weekly digest". */
  label: string;
  schedule: (now: number) => S;
  isDue: (schedule: S, now: number) => boolean;
  /** Stable id of the period, used for the completion marker. */
  key: (schedule: S) => string;
  ready: () => RecapReadiness;
  run: (schedule: S, now: number) => Promise<RecapRunOutcome>;
  /** Milliseconds since the epoch; injectable for tests. */
  now?: () => number;
  logger?: { log(message: string): void; warn(message: string): void };
  /** Backoff after a failed delivery. */
  retryDelayMs?: number;
};

export type RecapScheduler = {
  /** One scheduler tick; safe to call concurrently. */
  runOnce(): Promise<void>;
  /**
   * Start the boot delay and the recurring tick. Returns a stop function that
   * clears both timers.
   */
  start(options?: { bootDelayMs?: number; intervalMs?: number }): () => void;
};

const HOUR_MS = 60 * 60 * 1_000;

/**
 * Serialize account-record updates across the recurring runs.
 *
 * The recap runs patch `weeklyEmails` and the offer run patches
 * `subscriptionOffers`, and their catch-up windows can overlap (a December 24
 * review retried on a Sunday evening, for example). Running one at a time
 * keeps a late retry from replacing a state another run just wrote.
 */
export function createSerialQueue(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(task: () => Promise<T>): Promise<T> => {
    const next = tail.then(task, task);
    tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
}

export function createRecapScheduler<S>(
  options: RecapSchedulerOptions<S>,
): RecapScheduler {
  const now = options.now ?? Date.now;
  const logger = options.logger ?? console;
  const retryDelayMs = options.retryDelayMs ?? HOUR_MS;
  let inFlight: Promise<void> | undefined;
  let completedKey: string | undefined;
  let retryAt = 0;

  const runOnce = (): Promise<void> => {
    if (inFlight) return inFlight;
    const at = now();
    const schedule = options.schedule(at);
    if (!options.isDue(schedule, at)) return Promise.resolve();
    const key = options.key(schedule);
    if (at < retryAt || completedKey === key) return Promise.resolve();

    const readiness = options.ready();
    if (readiness === "defer") return Promise.resolve();
    if (readiness === "unavailable") {
      logger.warn(
        `${options.label}: trace analytics is unavailable; skipping the period`,
      );
      completedKey = key;
      return Promise.resolve();
    }

    inFlight = options
      .run(schedule, at)
      .then((result) => {
        if (result.failed > 0) {
          // Back off before retrying the failed members.
          retryAt = at + retryDelayMs;
        } else if (!result.skipped) {
          completedKey = key;
        }
        if (result.sent || result.failed) {
          logger.log(
            `${options.label}: ${result.sent} sent, ${result.failed} failed`,
          );
        }
      })
      .catch((error: unknown) => {
        retryAt = at + retryDelayMs;
        logger.warn(
          `${options.label} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      })
      .finally(() => {
        inFlight = undefined;
      });
    return inFlight;
  };

  const start = (
    input: { bootDelayMs?: number; intervalMs?: number } = {},
  ): (() => void) => {
    const boot = setTimeout(() => {
      void runOnce();
    }, input.bootDelayMs ?? 60_000);
    boot.unref();
    const timer = setInterval(() => {
      void runOnce();
    }, input.intervalMs ?? 15 * 60 * 1_000);
    timer.unref();
    return () => {
      clearTimeout(boot);
      clearInterval(timer);
    };
  };

  return { runOnce, start };
}
