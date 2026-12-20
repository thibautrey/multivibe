import { grantedCostOf, periodStartFor, quotaState, quotaWindows } from "./users.js";
import type {
  Account,
  PublicUserQuotaWindow,
  StoreFile,
  User,
  UserQuotaPeriod,
} from "./types.js";

/**
 * One normalized view of everything MultiVibe knows about a caller's
 * subscription, credits and usage. Every compatibility endpoint below is a
 * projection of this object: the accounting stays here, the adapters only
 * rename fields.
 *
 * Source data is already refreshed by the usage monitor (`accounts[].usage`)
 * and by the control plane (`users[].quota`, `users[].plan`,
 * `users[].windowUsage`). This module never calls a provider.
 */
export type QuotaSurface = {
  version: "multivibe-quota-v1";
  generatedAt: number;
  subject: {
    kind: "member" | "pool";
    id?: string;
    label: string;
    application?: string;
    plan?: {
      mode: "usage" | "subscription";
      name?: string;
      priceUsd?: number;
    };
  };
  period: {
    kind: UserQuotaPeriod;
    startsAt?: number;
    resetsAt?: number;
  };
  quota: {
    blocked: boolean;
    reasons: string[];
    credit?: QuotaMoneyAllowance;
    requests?: QuotaCounterAllowance;
    tokens?: QuotaCounterAllowance;
  };
  windows: QuotaSurfaceWindow[];
  provider: {
    fiveHour?: QuotaPercentWindow;
    weekly?: QuotaPercentWindow;
    monthly?: QuotaPercentWindow;
    credits?: QuotaPercentWindow;
    allowances: QuotaPercentWindow[];
  };
  balances: QuotaBalance[];
  spend: QuotaSpend[];
};

export type QuotaMoneyAllowance = {
  limitUsd?: number;
  usedUsd: number;
  /** Spend covered by the period allowance, bounded by `limitUsd`. */
  coveredUsd?: number;
  /** Period allowance left; excludes a purchased wallet. */
  allowanceRemainingUsd?: number;
  /** Period allowance left plus the prepaid wallet. */
  remainingUsd?: number;
};

export type QuotaCounterAllowance = {
  limit: number;
  used: number;
  remaining: number;
};

export type QuotaSurfaceWindow = {
  id: string;
  name: string;
  period: string;
  credit?: QuotaMoneyAllowance;
  requests?: QuotaCounterAllowance;
  tokens?: QuotaCounterAllowance;
  resetsAt?: number;
  blocked: boolean;
  /** Tightest remaining share across the caps this window defines. */
  percentRemaining?: number;
};

export type QuotaPercentWindow = {
  id: string;
  name: string;
  usedPercent: number;
  remainingPercent: number;
  resetsAt?: number;
  windowSeconds?: number;
  accounts?: number;
};

export type QuotaBalance = {
  label: string;
  unit: string;
  remaining: number;
  source: "wallet" | "provider";
};

export type QuotaSpend = {
  unit: string;
  amount: number;
};

export type QuotaSurfaceStore = Pick<StoreFile, "accounts" | "users" | "settings">;

/**
 * Paths a Codex build may read its WHAM usage document from, depending on the
 * backend base URL it was built with. Every one serves the same snapshot.
 */
export const CODEX_USAGE_PATHS = [
  "/backend-api/wham/usage",
  "/backend-api/codex/usage",
  "/api/codex/usage",
  "/wham/usage",
  "/codex/usage",
] as const;

export type QuotaSurfaceIdentity = {
  kind: "member" | "pool";
  userId?: string;
  application: string;
  label?: string;
};

const round = (value: number, digits = 6): number => {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};

const clampPercent = (value: number): number =>
  Number.isFinite(value)
    ? round(Math.max(0, Math.min(100, value)), 2)
    : 0;

const money = (value: number): number => round(value, 6);

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function activeUsage(user: User, now: Date): User["usage"] {
  const start = periodStartFor(user.quota.period, now);
  if (user.usage.periodStart && user.usage.periodStart < start) {
    return {
      periodStart: start,
      requests: 0,
      tokens: 0,
      costUsd: 0,
      tokensInput: 0,
      tokensInputCached: 0,
      tokensOutput: 0,
    };
  }
  return user.usage;
}

/** The instant the pay-as-you-go period reopens, when it has one. */
function quotaPeriodResetsAt(period: UserQuotaPeriod, now: Date): number | undefined {
  if (period === "total") return undefined;
  const start = new Date(periodStartFor(period, now));
  if (period === "day") start.setUTCDate(start.getUTCDate() + 1);
  else start.setUTCMonth(start.getUTCMonth() + 1);
  return start.getTime();
}

function moneyAllowance(
  limit: number | undefined,
  used: number,
  covered?: number,
  wallet?: number,
): QuotaMoneyAllowance | undefined {
  if (limit === undefined && wallet === undefined) return undefined;
  const boundedCovered =
    covered === undefined
      ? undefined
      : limit === undefined
        ? Math.max(0, Math.min(covered, used))
        : Math.max(0, Math.min(covered, limit));
  const allowance =
    limit === undefined ? 0 : Math.max(0, limit - (boundedCovered ?? Math.min(used, limit)));
  return {
    ...(limit === undefined ? {} : { limitUsd: money(limit) }),
    usedUsd: money(used),
    ...(boundedCovered === undefined ? {} : { coveredUsd: money(boundedCovered) }),
    allowanceRemainingUsd: money(allowance),
    remainingUsd: money(allowance + (wallet === undefined ? 0 : Math.max(0, wallet))),
  };
}

function counterAllowance(
  limit: number | undefined,
  used: number,
): QuotaCounterAllowance | undefined {
  if (limit === undefined) return undefined;
  return {
    limit,
    used,
    remaining: Math.max(0, limit - used),
  };
}

function percentFromCounters(
  credit: QuotaMoneyAllowance | undefined,
  requests: QuotaCounterAllowance | undefined,
  tokens: QuotaCounterAllowance | undefined,
): number | undefined {
  const shares: number[] = [];
  if (credit?.limitUsd !== undefined && credit.limitUsd > 0) {
    const covered = credit.coveredUsd ?? Math.min(credit.usedUsd, credit.limitUsd);
    shares.push(((credit.limitUsd - covered) / credit.limitUsd) * 100);
  }
  if (requests && requests.limit > 0) shares.push((requests.remaining / requests.limit) * 100);
  if (tokens && tokens.limit > 0) shares.push((tokens.remaining / tokens.limit) * 100);
  if (!shares.length) return undefined;
  return clampPercent(Math.min(...shares));
}

function planWindow(window: PublicUserQuotaWindow): QuotaSurfaceWindow {
  const credit = moneyAllowance(window.creditUsd, window.usage.costUsd);
  const requests = counterAllowance(window.maxRequests, window.usage.requests);
  const tokens = counterAllowance(window.maxTokens, window.usage.tokens);
  const label = window.label?.trim() || `${window.period} window`;
  return {
    id: window.id,
    name: `Plan ${label}`,
    period: window.period,
    ...(credit ? { credit } : {}),
    ...(requests ? { requests } : {}),
    ...(tokens ? { tokens } : {}),
    ...(window.resetsAt ? { resetsAt: window.resetsAt } : {}),
    blocked: window.blocked,
    ...(window.blocked
      ? { percentRemaining: 0 }
      : (() => {
          const percent = percentFromCounters(credit, requests, tokens);
          return percent === undefined ? {} : { percentRemaining: percent };
        })()),
  };
}

function providerWindow(
  id: string,
  name: string,
  accounts: Account[],
  pick: (account: Account) => { usedPercent?: number; resetAt?: number; windowSeconds?: number } | undefined,
): QuotaPercentWindow | undefined {
  let binding:
    | { usedPercent: number; resetAt?: number; windowSeconds?: number }
    | undefined;
  let count = 0;
  for (const account of accounts) {
    const window = pick(account);
    const used = finite(window?.usedPercent);
    if (used === undefined) continue;
    count += 1;
    const clamped = Math.max(0, Math.min(100, used));
    if (!binding || clamped > binding.usedPercent) {
      binding = {
        usedPercent: clamped,
        ...(finite(window?.resetAt) === undefined ? {} : { resetAt: window!.resetAt }),
        ...(finite(window?.windowSeconds) === undefined
          ? {}
          : { windowSeconds: window!.windowSeconds }),
      };
    }
  }
  if (!binding) return undefined;
  return {
    id,
    name,
    usedPercent: clampPercent(binding.usedPercent),
    remainingPercent: clampPercent(100 - binding.usedPercent),
    ...(binding.resetAt ? { resetsAt: binding.resetAt } : {}),
    ...(binding.windowSeconds ? { windowSeconds: binding.windowSeconds } : {}),
    accounts: count,
  };
}

function accountScope(
  store: QuotaSurfaceStore,
  userId: string | undefined,
): Account[] {
  return store.accounts.filter((account) => {
    if (account.enabled === false) return false;
    if (account.localRuntime !== undefined || account.multivibeCloud === true) return false;
    // An unrestricted surface (pool view, no user) reads every live account.
    // A member sees only the accounts that may actually serve them: their own
    // and explicitly shared ones. An ownerless account is the operator pool
    // and never appears in a member surface.
    if (userId === undefined) return true;
    if (account.sharedPool === true) return true;
    return account.ownerId === userId;
  });
}

function sumBalances(accounts: Account[]): {
  balances: QuotaBalance[];
  spend: QuotaSpend[];
} {
  const balanceByUnit = new Map<string, number>();
  const spendByUnit = new Map<string, number>();
  for (const account of accounts) {
    const balance = account.usage?.balance;
    const remaining = finite(balance?.remaining);
    const unit = typeof balance?.unit === "string" ? balance.unit.trim() : "";
    if (remaining !== undefined && unit) {
      balanceByUnit.set(unit, (balanceByUnit.get(unit) ?? 0) + remaining);
    }
    const amount = finite(account.usage?.spend?.amount);
    const spendUnit =
      typeof account.usage?.spend?.unit === "string" ? account.usage.spend.unit.trim() : "";
    if (amount !== undefined && spendUnit) {
      spendByUnit.set(spendUnit, (spendByUnit.get(spendUnit) ?? 0) + amount);
    }
  }
  const balances = [...balanceByUnit.entries()]
    .filter(([, value]) => value !== 0)
    .map(([unit, value]) => ({
      label: `Provider balance (${unit})`,
      unit,
      remaining: money(value),
      source: "provider" as const,
    }));
  const spend = [...spendByUnit.entries()].map(([unit, value]) => ({
    unit,
    amount: money(value),
  }));
  return { balances, spend };
}

function findUser(store: QuotaSurfaceStore, userId: string | undefined): User | undefined {
  if (!userId) return undefined;
  return (store.users ?? []).find((user) => user.id === userId);
}

export function buildQuotaSurface(
  store: QuotaSurfaceStore,
  identity: QuotaSurfaceIdentity,
  nowMs = Date.now(),
): QuotaSurface {
  const now = new Date(nowMs);
  const user = findUser(store, identity.userId);
  const accounts = accountScope(store, user?.id);
  const state = user ? quotaState(user, now) : undefined;
  const usage = user ? activeUsage(user, now) : undefined;
  // A carried balance widens the period allowance the surface reports; it is
  // spent before the allowance and it lifts the plan windows.
  const baseAllowance =
    user?.quota.creditUsd === undefined
      ? undefined
      : user.quota.creditUsd + Math.max(0, user.carryUsd ?? 0);
  const credit = moneyAllowance(
    baseAllowance,
    usage?.costUsd ?? 0,
    usage && user?.quota.creditUsd !== undefined
      ? grantedCostOf(usage, user.quota.creditUsd)
      : 0,
    user?.walletUsd,
  );
  const requests = counterAllowance(user?.quota.maxRequests, usage?.requests ?? 0);
  const tokens = counterAllowance(user?.quota.maxTokens, usage?.tokens ?? 0);
  const windows = (user ? quotaWindows(user, now) : []).map(planWindow);
  const { balances, spend: providerSpend } = sumBalances(accounts);
  const spend =
    user === undefined
      ? providerSpend
      : usage && usage.costUsd > 0
        ? [{ unit: "USD", amount: money(usage.costUsd) }]
        : [];
  if (user && typeof user.walletUsd === "number" && Number.isFinite(user.walletUsd) && user.walletUsd !== 0) {
    balances.unshift({
      label: "Wallet",
      unit: "USD",
      remaining: money(user.walletUsd),
      source: "wallet",
    });
  }

  const plan = user?.plan;
  const subject: QuotaSurface["subject"] = {
    kind: user ? "member" : "pool",
    ...(user ? { id: user.id } : {}),
    label:
      user?.name?.trim() ||
      user?.email ||
      identity.label?.trim() ||
      identity.application ||
      "MultiVibe",
    application: identity.application,
    ...(plan
      ? {
          plan: {
            mode: plan.mode,
            ...(plan.name ? { name: plan.name } : {}),
            ...(plan.priceUsd !== undefined ? { priceUsd: plan.priceUsd } : {}),
          },
        }
      : {}),
  };

  const basePercent = state?.blocked
    ? 0
    : percentFromCounters(credit, requests, tokens);
  const periodKind = user?.quota.period ?? "month";
  const periodResetsAt = user ? quotaPeriodResetsAt(periodKind, now) : undefined;

  return {
    version: "multivibe-quota-v1",
    generatedAt: nowMs,
    subject,
    period: {
      kind: periodKind,
      ...(user
        ? { startsAt: Date.parse(periodStartFor(periodKind, now)) }
        : {}),
      ...(periodResetsAt === undefined ? {} : { resetsAt: periodResetsAt }),
    },
    quota: {
      blocked: state?.blocked ?? false,
      reasons: state?.reasons ?? [],
      ...(credit ? { credit } : {}),
      ...(requests ? { requests } : {}),
      ...(tokens ? { tokens } : {}),
    },
    windows: [
      ...(credit || requests || tokens
        ? [
            {
              id: "usage",
              name: "Plan usage",
              period: user?.quota.period ?? "month",
              ...(credit ? { credit } : {}),
              ...(requests ? { requests } : {}),
              ...(tokens ? { tokens } : {}),
              ...(periodResetsAt === undefined ? {} : { resetsAt: periodResetsAt }),
              blocked: state?.blocked ?? false,
              ...(basePercent === undefined ? {} : { percentRemaining: basePercent }),
            } satisfies QuotaSurfaceWindow,
          ]
        : []),
      ...windows,
    ],
    provider: {
      ...(() => {
        const fiveHour = providerWindow("primary", "Provider 5 hours", accounts, (account) =>
          account.usage?.primary,
        );
        return fiveHour ? { fiveHour } : {};
      })(),
      ...(() => {
        const weekly = providerWindow("secondary", "Provider weekly", accounts, (account) =>
          account.usage?.secondary,
        );
        return weekly ? { weekly } : {};
      })(),
      ...(() => {
        const monthly = providerWindow("monthly", "Provider monthly", accounts, (account) =>
          account.usage?.monthly,
        );
        return monthly ? { monthly } : {};
      })(),
      ...(() => {
        const credits = providerWindow("credits", "Provider credits", accounts, (account) =>
          account.usage?.credits,
        );
        return credits ? { credits } : {};
      })(),
      allowances: accounts
        .flatMap((account) =>
          (account.usage?.allowances ?? []).flatMap((allowance, index) => {
            const used = finite(allowance.usedPercent);
            if (used === undefined) return [];
            return [
              {
                id: `allowance-${account.id}-${index}`,
                name: `Provider ${allowance.label}`,
                usedPercent: clampPercent(used),
                remainingPercent: clampPercent(100 - used),
                ...(allowance.resetAt ? { resetsAt: allowance.resetAt } : {}),
                ...(allowance.windowSeconds ? { windowSeconds: allowance.windowSeconds } : {}),
              },
            ];
          }),
        )
        .slice(0, 20),
    },
    balances,
    spend,
  };
}

// ---------------------------------------------------------------------------
// Compatibility adapters
// ---------------------------------------------------------------------------

const iso = (value: number | undefined): string | undefined => {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
};

const formatMoney = (amount: number, unit = "USD"): string =>
  `${amount.toFixed(2)} ${unit}`;

const surfaceSpendUsd = (surface: QuotaSurface): number =>
  surface.spend
    .filter((entry) => entry.unit.toUpperCase() === "USD")
    .reduce((total, entry) => total + entry.amount, 0);

const walletUsd = (surface: QuotaSurface): number =>
  surface.balances
    .filter((entry) => entry.source === "wallet" && entry.unit.toUpperCase() === "USD")
    .reduce((total, entry) => total + entry.remaining, 0);

/**
 * Total credit envelope for the period: the allowance cap plus the wallet at
 * its opening balance. `walletUsd` is the current balance, so wallet-covered
 * spend is added back to recover what the member had before spending. The
 * difference `envelope - used` is exactly `quota.credit.remainingUsd`, which
 * keeps OpenRouter's `total_credits - total_usage` contract correct even when
 * the allowance is exhausted and the wallet pays.
 */
function creditEnvelopeUsd(surface: QuotaSurface): number | undefined {
  const credit = surface.quota.credit;
  if (!credit) return undefined;
  const wallet = Math.max(0, walletUsd(surface));
  const covered = Math.max(0, credit.coveredUsd ?? 0);
  const walletSpend = Math.max(0, credit.usedUsd - covered);
  const envelope = (credit.limitUsd ?? 0) + wallet + walletSpend;
  return envelope > 0 ? money(envelope) : undefined;
}

export type QuotaV1Entry = {
  kind: "percent" | "value";
  name: string;
  resultType: "quota" | "rate_limit" | "usage" | "spend" | "budget" | "balance" | "status";
  percentRemaining?: number;
  value?: string;
  resetTimeIso?: string;
  observedAtIso?: string;
};

export function renderQuotaV1(surface: QuotaSurface): { version: "quota-v1"; entries: QuotaV1Entry[] } {
  const entries: QuotaV1Entry[] = [];
  const observedAtIso = iso(surface.generatedAt);
  const seen = new Set<string>();
  const uniqueName = (name: string): string => {
    const base = name.trim().slice(0, 80) || "Quota";
    let candidate = base;
    for (let suffix = 2; seen.has(candidate); suffix += 1) {
      const tail = ` ${suffix}`;
      candidate = `${base.slice(0, 80 - tail.length)}${tail}`;
    }
    seen.add(candidate);
    return candidate;
  };
  const push = (
    name: string,
    resultType: QuotaV1Entry["resultType"],
    percentRemaining: number | undefined,
    resetTimeIso?: string,
  ) => {
    if (percentRemaining === undefined) return;
    entries.push({
      kind: "percent",
      name: uniqueName(name),
      resultType,
      percentRemaining: clampPercent(percentRemaining),
      ...(resetTimeIso ? { resetTimeIso } : {}),
      ...(observedAtIso ? { observedAtIso } : {}),
    });
  };

  const provider = surface.provider;
  push(provider.fiveHour?.name ?? "Provider 5 hours", "quota", provider.fiveHour?.remainingPercent, iso(provider.fiveHour?.resetsAt));
  push(provider.weekly?.name ?? "Provider weekly", "quota", provider.weekly?.remainingPercent, iso(provider.weekly?.resetsAt));
  push(provider.monthly?.name ?? "Provider monthly", "quota", provider.monthly?.remainingPercent, iso(provider.monthly?.resetsAt));
  push(provider.credits?.name ?? "Provider credits", "quota", provider.credits?.remainingPercent, iso(provider.credits?.resetsAt));
  for (const allowance of provider.allowances) {
    push(allowance.name, "quota", allowance.remainingPercent, iso(allowance.resetsAt));
  }

  for (const window of surface.windows) {
    push(window.name, "quota", window.percentRemaining, iso(window.resetsAt));
  }
  if (surface.quota.requests) {
    push(
      "Plan requests",
      "rate_limit",
      surface.quota.requests.limit > 0
        ? (surface.quota.requests.remaining / surface.quota.requests.limit) * 100
        : undefined,
      iso(surface.period.resetsAt),
    );
  }
  if (surface.quota.tokens) {
    push(
      "Plan tokens",
      "quota",
      surface.quota.tokens.limit > 0
        ? (surface.quota.tokens.remaining / surface.quota.tokens.limit) * 100
        : undefined,
      iso(surface.period.resetsAt),
    );
  }

  for (const balance of surface.balances) {
    entries.push({
      kind: "value",
      name: uniqueName(balance.label),
      resultType: "balance",
      value: formatMoney(balance.remaining, balance.unit),
      ...(observedAtIso ? { observedAtIso } : {}),
    });
  }
  for (const spend of surface.spend) {
    entries.push({
      kind: "value",
      name: uniqueName(`Spend (${spend.unit})`),
      resultType: "spend",
      value: formatMoney(spend.amount, spend.unit),
      ...(observedAtIso ? { observedAtIso } : {}),
    });
  }
  if (!entries.length) {
    entries.push({
      kind: "value",
      name: "Quota",
      resultType: "status",
      value: "No subscription, window or balance is reported for this connection.",
      ...(observedAtIso ? { observedAtIso } : {}),
    });
  }
  return { version: "quota-v1", entries: entries.slice(0, 100) };
}

export function renderOpenRouterKey(
  surface: QuotaSurface,
  fallbackLabel = "MultiVibe",
): { data: Record<string, unknown> } {
  const limit = creditEnvelopeUsd(surface);
  const remaining = surface.quota.credit?.remainingUsd;
  const usage = money(surface.quota.credit?.usedUsd ?? surfaceSpendUsd(surface));
  const hasPurchasedCredit = surface.balances.some(
    (entry) => entry.unit.toUpperCase() === "USD" && entry.remaining > 0,
  );
  return {
    data: {
      label: surface.subject.plan?.name?.trim() || surface.subject.label || fallbackLabel,
      limit: limit === undefined ? null : money(limit),
      limit_remaining:
        limit === undefined || remaining === undefined
          ? null
          : money(Math.max(0, Math.min(remaining, limit))),
      usage,
      limit_reset:
        surface.period.kind === "day"
          ? "daily"
          : surface.period.kind === "month"
            ? "monthly"
            : null,
      is_free_tier: limit === undefined && !hasPurchasedCredit,
    },
  };
}

export function renderOpenRouterCredits(surface: QuotaSurface): {
  data: { total_credits: number; total_usage: number };
} {
  // Clients derive the remaining credit as `total_credits - total_usage`.
  // `remainingUsd` already stacks the period allowance and the wallet, and
  // `usedUsd` already includes wallet-covered spend, so adding the two gives a
  // difference that cannot double-count either source.
  const used = money(surface.quota.credit?.usedUsd ?? surfaceSpendUsd(surface));
  const envelope = creditEnvelopeUsd(surface);
  return {
    data: {
      total_credits: envelope ?? used,
      total_usage: used,
    },
  };
}

function usedPercentOf(window: QuotaPercentWindow | undefined): number | undefined {
  return window ? clampPercent(100 - window.remainingPercent) : undefined;
}

function windowFromSurface(
  provider: QuotaPercentWindow | undefined,
  planWindow: QuotaSurfaceWindow | undefined,
  period: "5h" | "week" | "month",
  fallbackSeconds: number,
): {
  usedPercent: number;
  resetsAt?: number;
  windowSeconds: number;
} | undefined {
  if (provider) {
    return {
      usedPercent: usedPercentOf(provider) ?? 0,
      ...(provider.resetsAt ? { resetsAt: provider.resetsAt } : {}),
      windowSeconds: provider.windowSeconds ?? fallbackSeconds,
    };
  }
  if (!planWindow || planWindow.percentRemaining === undefined) return undefined;
  return {
    usedPercent: clampPercent(100 - planWindow.percentRemaining),
    ...(planWindow.resetsAt ? { resetsAt: planWindow.resetsAt } : {}),
    windowSeconds: fallbackSeconds,
  };
}

/** The two rolling windows Codex renders, provider data first, plan windows second. */
function codexWindowSet(surface: QuotaSurface): {
  primary?: { usedPercent: number; resetsAt?: number; windowSeconds: number };
  secondary?: { usedPercent: number; resetsAt?: number; windowSeconds: number };
} {
  const planWindow = (period: string) =>
    surface.windows.find((window) => window.period === period && window.id !== "usage");
  return {
    primary: windowFromSurface(surface.provider.fiveHour, planWindow("5h"), "5h", 5 * 60 * 60),
    secondary: windowFromSurface(
      surface.provider.weekly,
      planWindow("week"),
      "week",
      7 * 24 * 60 * 60,
    ),
  };
}

/** USD the member can still spend: provider balances plus the prepaid wallet. */
function codexCreditBalanceUsd(surface: QuotaSurface): number {
  return Math.max(
    0,
    money(
      surface.balances
        .filter((entry) => entry.unit.toUpperCase() === "USD")
        .reduce((total, entry) => total + entry.remaining, 0),
    ),
  );
}

export function renderCodexWhamUsage(surface: QuotaSurface): Record<string, unknown> {
  const { primary, secondary } = codexWindowSet(surface);
  const balance = codexCreditBalanceUsd(surface);
  const planName = surface.subject.plan?.name?.toLowerCase() ?? "";
  const planType = ["free", "plus", "pro", "team", "business", "enterprise"].find((candidate) =>
    planName.includes(candidate),
  ) ?? (surface.subject.plan?.mode === "subscription" ? "pro" : "free");
  const window = (value: ReturnType<typeof windowFromSurface>) =>
    value
      ? {
          used_percent: round(value.usedPercent, 2),
          limit_window_seconds: value.windowSeconds,
          ...(value.resetsAt ? { reset_at: Math.floor(value.resetsAt / 1000) } : {}),
        }
      : null;
  return {
    plan_type: planType,
    rate_limit: {
      allowed: !surface.quota.blocked,
      limit_reached: surface.quota.blocked,
      primary_window: window(primary),
      secondary_window: window(secondary),
    },
    credits: {
      has_credits: balance > 0,
      unlimited: false,
      overage_limit_reached: false,
      balance: money(balance).toFixed(2),
    },
  };
}

/**
 * `GET /v1/usage/me`: the current-user spend endpoint a Codex custom provider
 * reads through `usage_url` (openai/codex `codex-rs/codex-api/src/endpoint/usage.rs`).
 *
 * Codex is strict about this body and offers no fallback: it deserializes
 * exactly one period whose `period` is `"month"`, requires `period_end` to be
 * after `period_start`, requires every amount to be a decimal string with two
 * to nine fraction digits, and treats a missing `effective_usage_limit` as a
 * protocol error -- only an explicit `null` means "no monthly cap".
 *
 * Returns null when MultiVibe's allowance for this caller is not monthly. A
 * daily or lifetime cap is never dressed up as a monthly one.
 */
export function renderCodexProviderUsage(
  surface: QuotaSurface,
): Record<string, unknown> | null {
  if (surface.period.kind !== "month") return null;
  const now = new Date(surface.generatedAt);
  const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  const nextMonthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
  const startMs = surface.period.startsAt ?? monthStart;
  const endMs = surface.period.resetsAt ?? nextMonthStart;
  // Codex rejects a non-positive reporting window outright.
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null;

  const spend = codexMonthlySpend(surface);
  const amount = (value: number | undefined): { amount: string; unit: "usd" } | null =>
    value === undefined ? null : { amount: Math.max(0, money(value)).toFixed(6), unit: "usd" };
  return {
    reached: codexSpendCapReached(surface),
    usage_periods: [
      {
        period: "month",
        period_start: Math.floor(startMs / 1000),
        period_end: Math.floor(endMs / 1000),
        current_usage_amount: amount(spend.usedUsd) ?? { amount: "0.000000", unit: "usd" },
        effective_usage_limit: amount(spend.limitUsd),
      },
    ],
  };
}

/**
 * The monthly cap Codex should render, plus the spend it is measured against.
 * `limitUsd` stays undefined unless a real monthly cap exists: the prepaid
 * wallet and daily or lifetime allowances are not monthly caps.
 */
function codexMonthlySpend(surface: QuotaSurface): {
  limitUsd?: number;
  usedUsd: number;
} {
  const candidates = [
    surface.quota.credit,
    ...surface.windows
      .filter((window) => window.period === "month" && window.id !== "usage")
      .map((window) => window.credit),
  ].filter((credit): credit is QuotaMoneyAllowance => credit !== undefined);
  const capped = candidates.filter(
    (credit) => credit.limitUsd !== undefined && credit.limitUsd > 0,
  );
  const remaining = (credit: QuotaMoneyAllowance): number =>
    (credit.limitUsd ?? 0) - (credit.coveredUsd ?? Math.min(credit.usedUsd, credit.limitUsd ?? 0));
  const binding = capped.reduce<QuotaMoneyAllowance | undefined>(
    (tightest, candidate) =>
      tightest === undefined || remaining(candidate) < remaining(tightest) ? candidate : tightest,
    undefined,
  );
  if (binding?.limitUsd !== undefined) {
    return { limitUsd: binding.limitUsd, usedUsd: binding.usedUsd };
  }
  const spend = surface.spend.find((entry) => entry.unit.toUpperCase() === "USD");
  return { usedUsd: surface.quota.credit?.usedUsd ?? spend?.amount ?? 0 };
}

/** Whether the monthly spend cap, rather than a suspension or a rolling window, is spent. */
function codexSpendCapReached(surface: QuotaSurface): boolean {
  const capReached = (credit: QuotaMoneyAllowance | undefined): boolean =>
    credit?.limitUsd !== undefined &&
    (credit.coveredUsd ?? credit.usedUsd) >= credit.limitUsd;
  // Only month-scoped windows count. `quota.reasons` is not month-scoped: a
  // spent 5-hour or daily window also reports "credit", and marking the monthly
  // report as reached then would contradict the cap it just printed.
  return surface.windows.some(
    (window) => window.period === "month" && capReached(window.credit),
  );
}

/**
 * The `x-codex-*` header family Codex parses on every model response
 * (`codex-rs/codex-api/src/rate_limits.rs`). It mirrors `renderCodexWhamUsage`
 * window for window so the headers and the WHAM body cannot disagree.
 *
 * A window MultiVibe does not know is omitted, never filled with a zero, and
 * the credits block is emitted whole because Codex ignores a partial one.
 */
export function renderCodexQuotaHeaders(surface: QuotaSurface): Record<string, string> {
  const headers: Record<string, string> = {};
  const { primary, secondary } = codexWindowSet(surface);
  for (const [name, window] of [
    ["primary", primary],
    ["secondary", secondary],
  ] as const) {
    if (!window) continue;
    headers[`x-codex-${name}-used-percent`] = round(window.usedPercent, 2).toFixed(2);
    headers[`x-codex-${name}-window-minutes`] = String(
      Math.max(0, Math.round(window.windowSeconds / 60)),
    );
    if (window.resetsAt) {
      headers[`x-codex-${name}-reset-at`] = String(Math.floor(window.resetsAt / 1000));
    }
  }
  const balance = codexCreditBalanceUsd(surface);
  headers["x-codex-credits-has-credits"] = balance > 0 ? "true" : "false";
  headers["x-codex-credits-unlimited"] = "false";
  headers["x-codex-credits-balance"] = balance.toFixed(2);
  return headers;
}

export function renderAnthropicOAuthUsage(surface: QuotaSurface): Record<string, unknown> {
  const planWindow = (period: string) =>
    surface.windows.find((window) => window.period === period && window.id !== "usage");
  const usage = (
    provider: QuotaPercentWindow | undefined,
    plan: QuotaSurfaceWindow | undefined,
  ) => {
    const used =
      provider !== undefined
        ? usedPercentOf(provider)
        : plan?.percentRemaining !== undefined
          ? clampPercent(100 - plan.percentRemaining)
          : undefined;
    if (used === undefined) return null;
    const resetsAt = provider?.resetsAt ?? plan?.resetsAt;
    return {
      utilization: round(used, 2),
      ...(iso(resetsAt) ? { resets_at: iso(resetsAt) } : {}),
    };
  };
  return {
    five_hour: usage(surface.provider.fiveHour, planWindow("5h")),
    seven_day: usage(surface.provider.weekly, planWindow("week")),
    seven_day_oauth_apps: null,
    seven_day_opus: null,
    seven_day_sonnet: null,
  };
}

export function renderDeepSeekBalance(surface: QuotaSurface): Record<string, unknown> {
  const wallet = surface.balances
    .filter((entry) => entry.source === "wallet" && entry.unit.toUpperCase() === "USD")
    .reduce((total, entry) => total + entry.remaining, 0);
  const provider = surface.balances
    .filter((entry) => entry.source === "provider" && entry.unit.toUpperCase() === "USD")
    .reduce((total, entry) => total + entry.remaining, 0);
  const granted = surface.quota.credit?.allowanceRemainingUsd ?? 0;
  const topped = money(wallet + provider);
  return {
    is_available: !surface.quota.blocked,
    balance_infos: [
      {
        currency: "USD",
        total_balance: money(granted + topped).toFixed(6),
        granted_balance: money(granted).toFixed(6),
        topped_up_balance: money(topped).toFixed(6),
      },
    ],
  };
}

export function renderLiteLlmKeyInfo(
  surface: QuotaSurface,
  keyPreview?: string,
): Record<string, unknown> {
  return {
    key: keyPreview ?? "",
    info: {
      key_alias: surface.subject.label,
      spend: money(surface.quota.credit?.usedUsd ?? surfaceSpendUsd(surface)),
      max_budget: surface.quota.credit?.limitUsd ?? null,
      budget_reset_at: iso(surface.period.resetsAt) ?? null,
      key_name: surface.subject.plan?.name ?? surface.subject.label,
      user_id: surface.subject.id ?? null,
    },
  };
}

export function renderZaiQuotaLimit(surface: QuotaSurface): Record<string, unknown> {
  const limits = [
    ["TOKENS_LIMIT", surface.provider.fiveHour],
    ["TOKENS_LIMIT_WEEKLY", surface.provider.weekly],
    ["TOKENS_LIMIT_MONTHLY", surface.provider.monthly],
  ]
    .filter((entry): entry is [string, QuotaPercentWindow] => entry[1] !== undefined)
    .map(([type, window]) => ({
      type,
      percentage: round(100 - window.remainingPercent, 2),
      ...(window.resetsAt ? { nextResetTime: window.resetsAt } : {}),
    }));
  return {
    code: 200,
    success: true,
    data: {
      ...(surface.subject.plan?.name ? { planName: surface.subject.plan.name } : {}),
      limits,
    },
  };
}

export function renderCopilotUser(surface: QuotaSurface): Record<string, unknown> {
  const weekly = surface.provider.weekly;
  const reset = iso(weekly?.resetsAt ?? surface.period.resetsAt);
  return {
    login: surface.subject.label,
    access_type_sku: surface.subject.plan?.name ?? "multivibe",
    copilot_plan: surface.subject.plan?.mode === "subscription" ? "individual" : "free",
    ...(weekly
      ? {
          quota_snapshots: {
            premium_interactions: {
              percent_remaining: weekly.remainingPercent,
              unlimited: false,
              ...(reset ? { quota_reset_date: reset } : {}),
            },
          },
        }
      : {}),
    ...(reset ? { quota_reset_date: reset } : {}),
  };
}

export function renderGeminiUserQuota(surface: QuotaSurface): Record<string, unknown> {
  const candidates: Array<{ remaining: number; resetsAt?: number }> = [
    ...(
      [surface.provider.fiveHour, surface.provider.weekly, surface.provider.monthly].filter(
        (window): window is QuotaPercentWindow => window !== undefined,
      )
    ).map((window) => ({
      remaining: window.remainingPercent,
      ...(window.resetsAt ? { resetsAt: window.resetsAt } : {}),
    })),
    ...surface.windows
      .filter((window) => window.percentRemaining !== undefined)
      .map((window) => ({
        remaining: window.percentRemaining!,
        ...(window.resetsAt ? { resetsAt: window.resetsAt } : {}),
      })),
  ];
  const tightest = candidates.reduce<{ remaining: number; resetsAt?: number } | undefined>(
    (lowest, candidate) => {
      if (!lowest) return candidate;
      if (candidate.remaining < lowest.remaining) return candidate;
      if (
        candidate.remaining === lowest.remaining &&
        candidate.resetsAt !== undefined &&
        (lowest.resetsAt === undefined || candidate.resetsAt < lowest.resetsAt)
      ) {
        return candidate;
      }
      return lowest;
    },
    undefined,
  );
  const reset = iso(tightest?.resetsAt ?? surface.period.resetsAt);
  return {
    buckets:
      tightest === undefined
        ? []
        : [
            {
              modelId: "multivibe",
              remainingFraction: round(tightest.remaining / 100, 6),
              ...(reset ? { resetTime: reset } : {}),
            },
          ],
  };
}

export function renderNativeUsage(surface: QuotaSurface): QuotaSurface {
  return surface;
}

export function renderNativeSubscription(surface: QuotaSurface): Record<string, unknown> {
  return {
    version: surface.version,
    generatedAt: new Date(surface.generatedAt).toISOString(),
    subject: surface.subject,
    period: {
      ...surface.period,
      ...(iso(surface.period.resetsAt) ? { resetsAtIso: iso(surface.period.resetsAt) } : {}),
    },
    plan: surface.subject.plan ?? null,
    quota: surface.quota,
    windows: surface.windows.map((window) => ({
      ...window,
      ...(iso(window.resetsAt) ? { resetsAtIso: iso(window.resetsAt) } : {}),
    })),
  };
}

/**
 * Capability advertisement for agents and clients that can discover a
 * provider's accounting surface before configuring a quota plugin.
 */
export function renderWellKnown(): Record<string, unknown> {
  return {
    name: "MultiVibe",
    version: "multivibe-quota-v1",
    capabilities: {
      usage: true,
      subscriptions: true,
      quotas: true,
      credits: true,
      balances: true,
      windows: ["5h", "day", "week", "month"],
      codexQuotaHeaders: true,
      codexProviderUsage: true,
      chatgptConversationInit: false,
    },
    auth: {
      type: "bearer",
      header: "Authorization",
      alternativeHeader: "x-api-key",
    },
    endpoints: {
      native: {
        quota: "/v1/quota",
        subscription: "/v1/subscription",
        usage: "/v1/usage",
      },
      openrouter: {
        key: "/v1/key",
        credits: "/v1/credits",
      },
      codex: {
        usage: "/backend-api/wham/usage",
        providerUsage: "/v1/usage/me",
        usageAliases: CODEX_USAGE_PATHS.slice(1),
      },
      anthropic: { usage: "/api/oauth/usage" },
      deepseek: { balance: "/user/balance" },
      litellm: { keyInfo: "/key/info" },
      zai: { quotaLimit: "/api/monitor/usage/quota/limit" },
      copilot: { user: "/copilot_internal/user" },
      gemini: { userQuota: "/v1internal:retrieveUserQuota" },
      quotaV1: "/v1/quota",
    },
  };
}
