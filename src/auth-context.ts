import type express from "express";

/**
 * Identity attached by the dashboard guard. `admin` can manage everything;
 * `member` is scoped to their own accounts, keys, traces and quota.
 */
export type AuthIdentity = {
  role: "admin" | "member";
  /** Absent for the legacy admin-token login. */
  userId?: string;
  via: "token" | "session";
};

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: AuthIdentity;
    }
  }
}

export function getAuth(req: express.Request): AuthIdentity | undefined {
  return req.auth;
}

export function requireAdmin(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
) {
  if (getAuth(req)?.role !== "admin") {
    return res.status(403).json({ error: "forbidden" });
  }
  next();
}

/**
 * The user id a request must be constrained to, or `undefined` for an admin
 * (no constraint). Never trust a `userId` query parameter from a member.
 */
export function scopedUserId(req: express.Request): string | undefined {
  const auth = getAuth(req);
  return auth && auth.role !== "admin" ? auth.userId : undefined;
}

export function ownsResource(req: express.Request, ownerId: string | undefined): boolean {
  const auth = getAuth(req);
  // The dashboard guard always sets `auth`; routers mounted without it are
  // trusted internal callers (and tests) and keep the unrestricted view.
  if (!auth || auth.role === "admin") return true;
  return Boolean(ownerId) && ownerId === auth.userId;
}

/**
 * The provider connections a request may see and manage.
 *
 * A connection belongs to the user who connected it — an administrator's
 * session is no exception: seeing a peer's provider would expose their
 * credentials usage, quotas and invoices. An account without `ownerId` is the
 * instance pool (created through the legacy admin token or by the host): admins
 * manage it, members never see it.
 */
export function accountOwnerScope(req: express.Request): {
  userId?: string;
  instancePool: boolean;
} {
  const auth = getAuth(req);
  return {
    userId: auth?.userId,
    // Routers mounted without the dashboard guard are trusted internal callers
    // and keep the unrestricted view, like `ownsResource`.
    instancePool: !auth || auth.role === "admin",
  };
}

/** True when the caller may read or change this provider connection. */
export function ownsAccount(
  req: express.Request,
  ownerId: string | undefined,
): boolean {
  const scope = accountOwnerScope(req);
  if (!ownerId) return scope.instancePool;
  return Boolean(scope.userId) && ownerId === scope.userId;
}

/** Throttle key for a request's account scope; never includes a peer's id. */
export function accountScopeKey(req: express.Request): string {
  const scope = accountOwnerScope(req);
  return `${scope.instancePool ? "pool" : "user"}:${scope.userId ?? "*"}`;
}
