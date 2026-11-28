import type { AdminTokenLoginMode, StoreSettings, User } from "./types.js";

/**
 * Policy for the legacy `ADMIN_TOKEN` browser sign-in.
 *
 * `auto` (the default) keeps the token usable only while no administrator
 * account can sign in on its own. Creating the first admin account therefore
 * retires the token login without ever locking the operator out: the switch
 * happens exactly when a replacement credential exists.
 */
export type AdminTokenLoginState = {
  enabled: boolean;
  mode: AdminTokenLoginMode;
  reason:
    | "explicit_enabled"
    | "explicit_disabled"
    | "no_admin_account"
    | "admin_account";
};

/** An active admin that can sign in without the legacy token. */
export function hasUsableAdminAccount(users: readonly User[]): boolean {
  return users.some(
    (user) =>
      user.role === "admin" &&
      user.status === "active" &&
      (Boolean(user.password) || (user.passkeys?.length ?? 0) > 0),
  );
}

export function normalizeAdminTokenLoginMode(
  value: unknown,
): AdminTokenLoginMode | undefined {
  return value === "auto" || value === "enabled" || value === "disabled"
    ? value
    : undefined;
}

/**
 * The environment wins over the settings file on purpose: it is the
 * break-glass path for a last admin who lost their password or a settings file
 * that cannot be read.
 */
function resolveMode(
  settings: StoreSettings,
  env: NodeJS.ProcessEnv,
): AdminTokenLoginMode {
  const fromEnv = normalizeAdminTokenLoginMode(
    String(env.MULTIVIBE_ADMIN_TOKEN_LOGIN ?? "").trim().toLowerCase(),
  );
  return (
    fromEnv ??
    normalizeAdminTokenLoginMode(settings.adminTokenLogin) ??
    "auto"
  );
}

export function adminTokenLoginState(
  users: readonly User[],
  settings: StoreSettings,
  env: NodeJS.ProcessEnv = process.env,
): AdminTokenLoginState {
  const mode = resolveMode(settings, env);
  if (mode === "enabled") {
    return { enabled: true, mode, reason: "explicit_enabled" };
  }
  if (mode === "disabled") {
    return { enabled: false, mode, reason: "explicit_disabled" };
  }
  return hasUsableAdminAccount(users)
    ? { enabled: false, mode, reason: "admin_account" }
    : { enabled: true, mode, reason: "no_admin_account" };
}
