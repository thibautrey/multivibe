import { randomBytes } from "node:crypto";
import { MULTIVIBE_CLOUD_API_BASE_URL } from "../config.js";
import type { NotificationEvent, NotificationResult } from "../notifications/types.js";
import type {
  Account,
  StoredProxyApiKey,
  User,
  UserOnboardingEmails,
} from "../types.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A member receives at most one onboarding email per gap, so a sequence that
 * was delayed (server off, mail relay down) catches up over days instead of
 * arriving as a burst.
 */
export const ONBOARDING_MIN_GAP_MS = 2 * DAY_MS;

/** Links embedded in the journey emails, all on the member's own instance. */
export type OnboardingLinks = {
  appUrl: string;
  providerSetupUrl: string;
  apiKeysUrl: string;
  docsUrl: string;
  activityUrl: string;
  unsubscribeUrl: string;
};

export type OnboardingContext = {
  user: User;
  /** Whole days since the account was created. */
  ageDays: number;
  /** The member owns at least one provider account. */
  hasProvider: boolean;
  /** The member owns at least one API key. */
  hasApiKey: boolean;
  /** Requests accounted to the member on this instance. */
  requestCount: number;
};

export type OnboardingStep = {
  id: string;
  /** First day the email may be sent. */
  afterDays: number;
  /** Last day it may be sent; older accounts are never onboarded. */
  untilDays: number;
  /** Pure state gate, evaluated on every run. */
  when: (context: OnboardingContext) => boolean;
  event: (links: OnboardingLinks, context: OnboardingContext) => NotificationEvent;
};

/**
 * The journey is deliberately declarative: a new email is a new entry here plus
 * its template in `notifications/templates.ts`. Conditions read member state,
 * never a one-off event, so a missed tick is caught up on the next run.
 */
export const ONBOARDING_STEPS: OnboardingStep[] = [
  {
    id: "connect_provider",
    afterDays: 3,
    untilDays: 21,
    when: (context) => !context.hasProvider,
    event: (links) => ({
      type: "onboarding_connect_provider",
      data: {
        ctaUrl: links.providerSetupUrl,
        unsubscribeUrl: links.unsubscribeUrl,
      },
    }),
  },
  {
    id: "create_api_key",
    afterDays: 5,
    untilDays: 21,
    when: (context) => !context.hasApiKey,
    event: (links) => ({
      type: "onboarding_create_api_key",
      data: {
        ctaUrl: links.apiKeysUrl,
        unsubscribeUrl: links.unsubscribeUrl,
      },
    }),
  },
  {
    id: "first_request",
    afterDays: 7,
    untilDays: 24,
    when: (context) => context.requestCount === 0,
    event: (links) => ({
      type: "onboarding_first_request",
      data: {
        ctaUrl: links.docsUrl,
        unsubscribeUrl: links.unsubscribeUrl,
      },
    }),
  },
  {
    id: "explore_features",
    afterDays: 14,
    untilDays: 30,
    when: (context) => context.requestCount > 0,
    event: (links) => ({
      type: "onboarding_explore_features",
      data: {
        ctaUrl: links.activityUrl,
        unsubscribeUrl: links.unsubscribeUrl,
      },
    }),
  },
];

export type OnboardingStore = {
  listUsers(): Promise<User[]>;
  patchUser(id: string, patch: Partial<User>): Promise<User | null>;
  listAccounts(): Promise<Account[]>;
  listProxyApiKeys(): Promise<StoredProxyApiKey[]>;
};

export type OnboardingSender = (
  user: User,
  event: NotificationEvent,
) => Promise<NotificationResult>;

export type OnboardingRunResult = {
  scanned: number;
  sent: Array<{ userId: string; step: string }>;
  failed: Array<{ userId: string; step: string; error?: string }>;
  /** Set when mail delivery is disabled or incomplete for this run. */
  skipped?: "not_configured";
};

export type RunOnboardingJourneyOptions = {
  store: OnboardingStore;
  send: OnboardingSender;
  /** Milliseconds since the epoch; injectable for tests. */
  now?: number;
  /** Dashboard origin; defaults to the public cloud URL. */
  appUrl?: string;
  /**
   * Whether account email is enabled and complete. Checked once per run so a
   * disabled relay does not write a skipped delivery per member every hour.
   */
  mailReady?: () => Promise<boolean>;
  /** Override the journey, mostly for tests and advanced embeddings. */
  steps?: OnboardingStep[];
  logger?: { warn(message: string): void };
};

function baseUrl(value: string | undefined): string {
  const candidate = (value ?? MULTIVIBE_CLOUD_API_BASE_URL).trim();
  return (candidate || MULTIVIBE_CLOUD_API_BASE_URL).replace(/\/+$/, "");
}

export function onboardingLinks(
  appUrl: string | undefined,
  token: string,
): OnboardingLinks {
  const base = baseUrl(appUrl);
  return {
    appUrl: base,
    providerSetupUrl: `${base}/?tab=accounts&setup=provider`,
    apiKeysUrl: `${base}/?tab=api-keys`,
    docsUrl: `${base}/?tab=docs`,
    activityUrl: `${base}/?tab=tracing`,
    unsubscribeUrl: `${base}/unsubscribe/onboarding?token=${encodeURIComponent(token)}`,
  };
}

function stateFor(user: User): UserOnboardingEmails {
  return user.onboardingEmails ?? { sent: {} };
}

function requestCount(user: User): number {
  const count = user.usage?.requests;
  return Number.isFinite(count) && count > 0 ? count : 0;
}

function isJourneyCandidate(user: User): boolean {
  return (
    user.role === "member" &&
    user.status === "active" &&
    Boolean(user.email) &&
    // The master switch mutes every optional list at once; the service refuses
    // the send too, but a muted member should not advance the journey.
    !user.emailPreferences?.optedOutAt &&
    !stateFor(user).optedOutAt
  );
}

/**
 * Send the next due onboarding email to every member, one email each per run.
 *
 * Idempotent per step: the send time is written to `onboardingEmails.sent`
 * only after the transport reports `sent`, so a failed delivery stays eligible
 * for the next tick. The unsubscribe token is persisted before the send so the
 * link in the message works immediately.
 */
export async function runOnboardingJourney(
  options: RunOnboardingJourneyOptions,
): Promise<OnboardingRunResult> {
  const now = options.now ?? Date.now();
  const steps = options.steps ?? ONBOARDING_STEPS;
  const result: OnboardingRunResult = { scanned: 0, sent: [], failed: [] };
  const users = await options.store.listUsers();
  result.scanned = users.length;
  const candidates = users.filter(isJourneyCandidate);
  if (candidates.length === 0) return result;

  if (options.mailReady && !(await options.mailReady())) {
    return { ...result, skipped: "not_configured" };
  }

  const [accounts, apiKeys] = await Promise.all([
    options.store.listAccounts(),
    options.store.listProxyApiKeys(),
  ]);
  const providerOwners = new Set(
    accounts.flatMap((account) => (account.ownerId ? [account.ownerId] : [])),
  );
  const keyOwners = new Set(
    apiKeys.flatMap((key) => (key.ownerId ? [key.ownerId] : [])),
  );

  for (const user of candidates) {
    let state = stateFor(user);
    // One email per gap, across the whole journey.
    if (state.lastSentAt && now - state.lastSentAt < ONBOARDING_MIN_GAP_MS) {
      continue;
    }
    const ageDays = (now - user.createdAt) / DAY_MS;
    if (!Number.isFinite(ageDays) || ageDays < 0) continue;

    const context: OnboardingContext = {
      user,
      ageDays,
      hasProvider: providerOwners.has(user.id),
      hasApiKey: keyOwners.has(user.id),
      requestCount: requestCount(user),
    };
    const step = steps.find(
      (candidate) =>
        !state.sent[candidate.id] &&
        context.ageDays >= candidate.afterDays &&
        context.ageDays <= candidate.untilDays &&
        candidate.when(context),
    );
    if (!step) continue;

    let token = state.token;
    if (!token) {
      token = randomBytes(32).toString("base64url");
      state = { ...state, token };
      try {
        await options.store.patchUser(user.id, { onboardingEmails: state });
      } catch (error) {
        options.logger?.warn(
          `onboarding: could not store the unsubscribe token for ${user.id}: ${errorText(error)}`,
        );
        continue;
      }
    }

    const links = onboardingLinks(options.appUrl, token);
    let outcome: NotificationResult;
    try {
      outcome = await options.send({ ...user, onboardingEmails: state }, step.event(links, context));
    } catch (error) {
      result.failed.push({ userId: user.id, step: step.id, error: errorText(error) });
      options.logger?.warn(
        `onboarding: ${step.id} email failed for ${user.id}: ${errorText(error)}`,
      );
      continue;
    }
    if (outcome.status !== "sent") {
      if (outcome.status === "failed") {
        result.failed.push({ userId: user.id, step: step.id, error: outcome.error });
      }
      continue;
    }

    state = {
      ...state,
      sent: { ...state.sent, [step.id]: now },
      lastSentAt: now,
    };
    try {
      await options.store.patchUser(user.id, { onboardingEmails: state });
    } catch (error) {
      // The email is already delivered; keep it in the result so an operator
      // can see why the same step may be attempted again.
      options.logger?.warn(
        `onboarding: sent ${step.id} but could not record it for ${user.id}: ${errorText(error)}`,
      );
    }
    result.sent.push({ userId: user.id, step: step.id });
  }

  return result;
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error ?? ""))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}
