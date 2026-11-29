/**
 * Budget for authenticated operator surfaces (dashboard, admin routers, host
 * menu). The dashboard and the menu-bar app poll over loopback, so the window
 * only has to stop a request flood, not shape normal traffic.
 *
 * The native edge proxies over loopback and never sets forwarding headers, so
 * a client-supplied `X-Forwarded-For`/`Forwarded` must not turn the request
 * into a validation error.
 */
export const ADMIN_RATE_LIMIT_OPTIONS = {
  windowMs: 60_000,
  limit: 600,
  validate: { xForwardedForHeader: false, forwardedHeader: false },
} as const;
