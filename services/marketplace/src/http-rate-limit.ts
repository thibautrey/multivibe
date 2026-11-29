/**
 * Request budget for the broker's public surfaces. Stripe webhooks and
 * instance calls arrive in short bursts, so the window only has to stop a
 * flood, not shape normal traffic.
 *
 * The broker terminates its own HTTP connections; a client-supplied
 * `X-Forwarded-For`/`Forwarded` must not turn the request into a validation
 * error.
 */
export const MARKETPLACE_RATE_LIMIT_OPTIONS = {
  windowMs: 60_000,
  limit: 600,
  validate: { xForwardedForHeader: false, forwardedHeader: false },
} as const;
