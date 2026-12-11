import type { AccountStore } from "../store.js";

/**
 * Anonymous token ranking shown in a usage recap.
 *
 * A recap only ever carries the recipient's own position and the size of the
 * anonymous cohort. No other member's name, amount or identifier is available
 * to the template, so a forwarded email cannot expose anyone else's usage.
 */
export type TokenRankSummary = {
  /** 1-based position among the cohort, best first. Ties share a rank. */
  rank: number;
  /** Members with a positive token count in the cohort. */
  participants: number;
  /** Share of the cohort strictly behind this member, from 0 to 100. */
  aheadPercent: number;
};

/**
 * Payloads for every account email MultiVibe can send.
 *
 * The map is the extension point: add a key here, then add its renderer in
 * `templates.ts`. The switch on `event.type` is exhaustive, so the compiler
 * rejects a new event type until it has a template.
 */
export type NotificationPayloads = {
  /**
   * Remaining credit (period allowance plus prepaid wallet) fell to the
   * member's low-balance threshold.
   */
  balance_low: {
    /** Remaining credit: period allowance plus prepaid wallet. */
    remainingCreditUsd: number;
    thresholdUsd?: number;
    /** Absolute http(s) link override; defaults to `<appUrl>/billing`. */
    ctaUrl?: string;
  };
  /** A card top-up was credited to the prepaid wallet. */
  topup_succeeded: {
    amountUsd: number;
    /** Wallet balance after the top-up, when known. */
    balanceUsd?: number;
    /** Absolute http(s) link override; defaults to `<appUrl>/billing`. */
    ctaUrl?: string;
  };
  /**
   * One-time announcement: the instance now carries a subscriber's unspent
   * monthly allowance into the next month. Sent when the administrator turns
   * the option on, never per member action.
   */
  billing_carry_over_enabled: {
    /** Absolute http(s) link override; defaults to `<appUrl>/billing`. */
    ctaUrl?: string;
    /** Plan the member is subscribed to, when known. */
    planName?: string;
    /** The member's monthly allowance, when the plan defines one. */
    monthlyCreditUsd?: number;
  };
  /** An administrator added credit to the account. */
  credit_added: {
    amountUsd: number;
    /** Prepaid balance after the credit, when the movement touched the wallet. */
    balanceUsd?: number;
    /** Note the administrator attached to the movement, when present. */
    note?: string;
    /** Absolute http(s) link override; defaults to `<appUrl>/billing`. */
    ctaUrl?: string;
  };
  /** An admin asked the dashboard to prove delivery works. */
  test_email: {
    /** Absolute http(s) link override; defaults to `<appUrl>/billing`. */
    ctaUrl?: string;
  };
  /** The member reached a configured spend limit. */
  spend_limit_reached: {
    limitUsd: number;
    spentUsd?: number;
    /** Human label such as "November 2026"; no dates are computed here. */
    periodLabel?: string;
    /** Absolute http(s) link override; defaults to `<appUrl>/billing`. */
    ctaUrl?: string;
  };
  /** Journey: no provider account has been added yet. */
  onboarding_connect_provider: {
    /** Absolute http(s) link override; defaults to the Providers page. */
    ctaUrl?: string;
    /** Absolute http(s) one-click unsubscribe link for product tips. */
    unsubscribeUrl?: string;
  };
  /** Journey: the member has no API key of their own yet. */
  onboarding_create_api_key: {
    ctaUrl?: string;
    unsubscribeUrl?: string;
  };
  /** Journey: no request has been recorded yet. */
  onboarding_first_request: {
    ctaUrl?: string;
    unsubscribeUrl?: string;
  };
  /** Journey: requests are flowing; introduce tracing, aliases and keys. */
  onboarding_explore_features: {
    ctaUrl?: string;
    unsubscribeUrl?: string;
  };
  /** Weekly usage recap, sent Sunday evening to members who used the API. */
  weekly_digest: {
    /** Absolute http(s) link override; defaults to the Activity page. */
    ctaUrl?: string;
    /** Absolute http(s) one-click unsubscribe link for weekly recaps. */
    unsubscribeUrl?: string;
    /** Human label for the covered window, computed by the digest engine. */
    periodLabel: string;
    requests: number;
    /** Share of requests that succeeded, from 0 to 100. */
    successRate: number;
    /** Distinct days in the window with at least one request. */
    activeDays: number;
    tokensInput: number;
    tokensOutput: number;
    tokensTotal: number;
    costUsd: number;
    avgLatencyMs: number;
    topModel?: string;
    topModelRequests?: number;
    busiestDay?: string;
    busiestDayRequests?: number;
    /** Position among members by total tokens generated this week. */
    tokensRankWeek?: TokenRankSummary;
    /** Position among members by total tokens generated this month. */
    tokensRankMonth?: TokenRankSummary;
    /**
     * Estimated carbon footprint of the member's own usage. Present only when
     * the instance has a configured runtime and a saved grid snapshot.
     */
    carbon?: {
      /** Grams of CO₂e over the covered window. */
      co2Grams: number;
      /** Tokens the attribution could price. */
      tokens: number;
      /** Share of the member's tokens that ran on a hosted runtime (0..1). */
      coverageRatio?: number;
      /**
       * What the same tokens would have emitted on the administrator's
       * reference provider. Absent when no model used has an equivalent.
       */
      comparison?: {
        label: string;
        co2Grams: number;
        /** Other reference profiles that also took part. */
        extraProfiles: number;
      };
    };
  };
  /**
   * Promotional monthly offer for members still billed pay-as-you-go, showing
   * what an enabled plan would have cost against their own usage. The numbers
   * are an estimate from the analytics index and the plan's published price.
   */
  subscription_offer: {
    /** Absolute http(s) link override; defaults to the pricing page. */
    ctaUrl?: string;
    /** Absolute http(s) one-click unsubscribe link for subscription offers. */
    unsubscribeUrl?: string;
    /** Human label for the covered window, computed by the nudge engine. */
    periodLabel: string;
    /** Days of usage compared, normally 28. */
    windowDays: number;
    requests: number;
    tokensTotal: number;
    /** Pay-as-you-go spend over the window, in USD. */
    costUsd: number;
    planName: string;
    /** Published monthly price of the recommended plan, in USD. */
    planPriceUsd: number;
    /** `costUsd` minus `planPriceUsd`, in USD. */
    savingsUsd: number;
    /**
     * Present when deferring part of the member's peak usage unlocks a cheaper
     * plan. The figures are a projection on the operator's off-peak rate card,
     * not a measured rate.
     */
    offPeak?: {
      /** Share of the on-peak usage the projection moves, in percent. */
      sharePercent: number;
      /** Human label of the operator's off-peak windows and timezone. */
      windowLabel: string;
      /** Four-week spend projected once that share runs off-peak, in USD. */
      projectedCostUsd: number;
      planName: string;
      planPriceUsd: number;
      savingsUsd: number;
    };
    /**
     * Present when carrying the same usage entirely during peak hours needs a
     * larger plan than the recommendation.
     */
    allOnPeak?: {
      /** Four-week spend repriced as if every request ran on-peak, in USD. */
      costUsd: number;
      planName: string;
      planPriceUsd: number;
    };
  };
  /**
   * Annual usage recap, sent on December 24 to members who used the API during
   * the year. It replaces nothing: the regular weekly recap keeps its own
   * schedule.
   */
  yearly_recap: {
    /** Absolute http(s) link override; defaults to the Activity page. */
    ctaUrl?: string;
    /** Absolute http(s) one-click unsubscribe link for usage recaps. */
    unsubscribeUrl?: string;
    /** Calendar year covered, for example 2026. */
    year: number;
    /** Human label for the covered window, computed by the recap engine. */
    periodLabel: string;
    requests: number;
    /** Share of requests that succeeded, from 0 to 100. */
    successRate: number;
    /** Distinct days in the year with at least one request. */
    activeDays: number;
    tokensInput: number;
    tokensOutput: number;
    tokensTotal: number;
    costUsd: number;
    avgLatencyMs: number;
    topModel?: string;
    topModelRequests?: number;
    /** Distinct models used during the year. */
    modelsUsed?: number;
    busiestMonth?: string;
    busiestMonthRequests?: number;
    favoriteWeekday?: string;
    favoriteWeekdayRequests?: number;
    /** Longest run of consecutive days with at least one request. */
    longestStreakDays?: number;
    /** Position among members by total tokens generated this year. */
    tokensRank?: TokenRankSummary;
  };
  /** An administrator created or refreshed a single-use account invitation. */
  member_invite: {
    /** Absolute accept link containing the one-time token. */
    inviteUrl: string;
    /** Epoch ms when the invitation stops working. */
    expiresAt?: number;
    /** Display name of the inviting instance, when known. */
    instanceName?: string;
  };
  /**
   * A member asked to recover their password, or an administrator triggered the
   * recovery from the Users tab. The link is single-use and short-lived.
   */
  password_reset: {
    /** Absolute reset link containing the one-time token. */
    resetUrl: string;
    /** Epoch ms when the reset link stops working. */
    expiresAt?: number;
    /** Display name of the instance, when known. */
    instanceName?: string;
  };
};

export type NotificationEventType = keyof NotificationPayloads;

export type NotificationEventData<K extends NotificationEventType> =
  NotificationPayloads[K];

/** Discriminated event accepted by the notification service. */
export type NotificationEvent = {
  [K in NotificationEventType]: { type: K; data: NotificationPayloads[K] };
}[NotificationEventType];

/** Input for the recipient-only API, `sendNotification({ to, type, data })`. */
export type SendNotificationInput = {
  to: string;
} & NotificationEvent;

export type RenderedEmail = {
  subject: string;
  html: string;
  text: string;
  /** Extra transport headers, for example `List-Unsubscribe`. */
  headers?: Record<string, string>;
};

export type EmailMessage = {
  to: string;
  from: string;
  replyTo?: string;
  subject: string;
  html: string;
  text: string;
  /** Extra transport headers; values must be single-line. */
  headers?: Record<string, string>;
};

export type EmailTransportResult = { messageId?: string } | void;

/** Injectable transport boundary; production uses nodemailer over SMTP. */
export interface EmailTransport {
  send(message: EmailMessage): Promise<EmailTransportResult>;
}

export type NotificationSkipReason =
  | "disabled"
  | "incomplete_config"
  | "user_not_found"
  | "missing_email"
  /** The member muted every optional email; billing and security still send. */
  | "opted_out";

export type NotificationResult =
  | {
      status: "sent";
      type: NotificationEventType;
      to: string;
      messageId?: string;
    }
  | {
      status: "skipped";
      type: NotificationEventType;
      reason: NotificationSkipReason;
    }
  | {
      status: "failed";
      type: NotificationEventType;
      /** Sanitized error text; never contains SMTP credentials. */
      error: string;
    };

/**
 * The subset of the account store the notifier needs.
 *
 * `patchUser` is optional so the narrow doubles used by password recovery and
 * the admin notifier still satisfy it; without it the service simply skips
 * minting the master-unsubscribe token, and an email loses its footer link but
 * is still delivered. The real store always provides both.
 */
export type NotificationUserLookup = Pick<AccountStore, "findUser"> &
  Partial<Pick<AccountStore, "patchUser">>;
