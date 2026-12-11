import React, { useState } from "react";
import { ApiError } from "../../lib/api";
import { accountInitials } from "../../lib/ui";
import { activeLocale, useT } from "../../i18n";
import type { DashboardUser, StoreSettings } from "../../types";

type Api = (path: string, init?: RequestInit) => Promise<any>;

export type AccountPage = "account" | "notifications" | "security" | "privacy";

const PAGE_TITLES: Record<AccountPage, string> = {
  account: "Account",
  notifications: "Notifications",
  security: "Security",
  privacy: "Privacy",
};

type Props = {
  page: AccountPage;
  api: Api;
  user: DashboardUser | null;
  role: "admin" | "member" | null;
  /** The demo instance never writes; show the surface without live forms. */
  demo: boolean;
  /** A legacy admin-token session has no user record to edit. */
  tokenSession: boolean;
  onUser: (user: DashboardUser) => void;
  onOpenUsers: () => void;
  passkeysSupported: boolean;
  passkeyLocalhostUrl: string;
  /** Workspace sharing preferences, read on the Privacy page. */
  settings: StoreSettings;
  /** Writes workspace settings; the server restricts this to administrators. */
  patchSettings: (body: Partial<StoreSettings>) => Promise<void>;
};

function errorCode(error: unknown): string {
  if (!(error instanceof ApiError)) return "";
  try {
    return String((JSON.parse(error.message) as { error?: string }).error ?? "");
  } catch {
    return "";
  }
}

function date(value: number | undefined): string {
  return typeof value === "number" && value > 0
    ? new Date(value).toLocaleString(activeLocale(), { dateStyle: "medium" })
    : "—";
}

function PersonIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="8.5" r="3.6" />
      <path d="M4.8 20c.6-3.7 3.3-5.6 7.2-5.6s6.6 1.9 7.2 5.6" />
    </svg>
  );
}

function KeyIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="8" cy="15" r="4" />
      <path d="m11 12 8-8M15 8l3 3M17 6l2 2" />
    </svg>
  );
}

function LockIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <rect x="5" y="10" width="14" height="11" rx="2" />
      <path d="M8 10V7a4 4 0 0 1 8 0v3" />
    </svg>
  );
}

function MailIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="m3.5 6.5 8.5 6 8.5-6" />
    </svg>
  );
}

function ShareIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="6" cy="12" r="2.6" />
      <circle cx="18" cy="6" r="2.6" />
      <circle cx="18" cy="18" r="2.6" />
      <path d="m8.4 10.8 7.2-3.6M8.4 13.2l7.2 3.6" />
    </svg>
  );
}

/**
 * The user's own surfaces, reached from the account menu: profile, email
 * preferences, password and passkeys. They share one component so the account
 * record, drafts and busy states survive a switch between the pages.
 * Credentials that belong to the instance (providers, keys, members) live
 * elsewhere; these pages are limited to what the signed-in person may change
 * about themselves.
 */
export function AccountTab({
  page,
  api,
  user,
  role,
  demo,
  tokenSession,
  onUser,
  onOpenUsers,
  passkeysSupported,
  passkeyLocalhostUrl,
  settings,
  patchSettings,
}: Props) {
  const t = useT();

  const [email, setEmail] = useState(user?.email ?? "");
  const [name, setName] = useState(user?.name ?? "");
  const [profilePassword, setProfilePassword] = useState("");
  const [profileBusy, setProfileBusy] = useState(false);
  const [profileError, setProfileError] = useState("");
  const [profileStatus, setProfileStatus] = useState("");

  const [currentPassword, setCurrentPassword] = useState("");
  const [nextPassword, setNextPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [passwordBusy, setPasswordBusy] = useState(false);
  const [passwordError, setPasswordError] = useState("");
  const [passwordStatus, setPasswordStatus] = useState("");

  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const [passkeyStatus, setPasskeyStatus] = useState("");

  const [tipsBusy, setTipsBusy] = useState(false);
  const [tipsError, setTipsError] = useState("");
  const [tipsStatus, setTipsStatus] = useState("");

  const [sharingBusy, setSharingBusy] = useState(false);
  const [sharingError, setSharingError] = useState("");
  const [sharingStatus, setSharingStatus] = useState("");

  // The page receives the session record; keep the draft in sync when the
  // server returns a normalized value (lowercased email, trimmed name) or when
  // another surface changes the record.
  const [syncedUser, setSyncedUser] = useState(user);
  if (user !== syncedUser) {
    setSyncedUser(user);
    setEmail(user?.email ?? "");
    setName(user?.name ?? "");
  }

  const emailChanged = Boolean(user) && email.trim().toLowerCase() !== (user?.email ?? "");
  const readOnly = demo || tokenSession || !user;

  const saveProfile = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!user || readOnly) return;
    setProfileBusy(true);
    setProfileError("");
    setProfileStatus("");
    try {
      const result = (await api("auth/account", {
        method: "PATCH",
        body: JSON.stringify({
          email: email.trim(),
          name: name.trim(),
          ...(emailChanged && user.hasPassword ? { currentPassword: profilePassword } : {}),
        }),
      })) as { user: DashboardUser };
      onUser(result.user);
      setProfilePassword("");
      setProfileStatus(t("Profile updated."));
    } catch (error) {
      const code = errorCode(error);
      setProfileError(
        code === "invalid_password"
          ? t("That password is not correct.")
          : code === "email_taken"
            ? t("That email address is already used by another account.")
            : code === "invalid_email"
              ? t("Enter a valid email address.")
              : t("Your profile could not be saved."),
      );
    } finally {
      setProfileBusy(false);
    }
  };

  const saveEmailPreference = async (
    patch: {
      productTips?: boolean;
      weeklyRecap?: boolean;
      subscriptionOffers?: boolean;
      allEmails?: boolean;
    },
    on: string,
    off: string,
    enabled: boolean,
  ) => {
    if (!user || readOnly) return;
    setTipsBusy(true);
    setTipsError("");
    setTipsStatus("");
    try {
      const result = (await api("auth/account", {
        method: "PATCH",
        body: JSON.stringify(patch),
      })) as { user: DashboardUser };
      if (result?.user) onUser(result.user);
      setTipsStatus(enabled ? on : off);
    } catch {
      setTipsError(t("Your email preferences could not be saved."));
    } finally {
      setTipsBusy(false);
    }
  };

  const saveProductTips = (enabled: boolean) =>
    saveEmailPreference(
      { productTips: enabled },
      t("Product tips are on."),
      t("Product tips are off."),
      enabled,
    );

  const saveWeeklyRecap = (enabled: boolean) =>
    saveEmailPreference(
      { weeklyRecap: enabled },
      t("Usage recaps are on."),
      t("Usage recaps are off."),
      enabled,
    );

  const saveSubscriptionOffers = (enabled: boolean) =>
    saveEmailPreference(
      { subscriptionOffers: enabled },
      t("Subscription offers are on."),
      t("Subscription offers are off."),
      enabled,
    );

  /**
   * Master switch: mutes every optional email at once. The per-list boxes below
   * keep their own value and simply stop applying while it is off, so turning it
   * back on restores the member's choices.
   */
  const saveAllEmails = (enabled: boolean) =>
    saveEmailPreference(
      { allEmails: enabled },
      t("Optional emails are on."),
      t("Optional emails are off."),
      enabled,
    );

  /**
   * Anonymous sharing is a workspace-wide preference: only administrators can
   * read or change it, and the Copy makes clear what leaves the machine.
   */
  const saveSharing = async (
    preference: "usage" | "benchmarks",
    enabled: boolean,
  ) => {
    setSharingBusy(true);
    setSharingError("");
    setSharingStatus("");
    try {
      if (preference === "usage") {
        await patchSettings({ anonymousUsageSharingEnabled: enabled });
        setSharingStatus(
          enabled
            ? t("Anonymous model demand sharing is enabled for future usage.")
            : t("Sharing stopped and unsent data was deleted."),
        );
      } else {
        await patchSettings({ communityBenchmarksSharingEnabled: enabled });
        setSharingStatus(
          enabled
            ? t("Community benchmarks sharing is enabled. The first report covers the next completed day.")
            : t("Community benchmarks sharing stopped and unsent data was deleted."),
        );
      }
    } catch {
      setSharingError(t("Sharing preferences could not be saved."));
    } finally {
      setSharingBusy(false);
    }
  };

  const savePassword = async (event: React.FormEvent) => {
    event.preventDefault();
    if (readOnly) return;
    setPasswordError("");
    setPasswordStatus("");
    if (nextPassword !== confirmPassword) {
      setPasswordError(t("The two passwords do not match."));
      return;
    }
    setPasswordBusy(true);
    try {
      await api("auth/password", {
        method: "POST",
        body: JSON.stringify({
          currentPassword,
          newPassword: nextPassword,
        }),
      });
      setCurrentPassword("");
      setNextPassword("");
      setConfirmPassword("");
      setPasswordStatus(t("Password updated."));
      if (user && !user.hasPassword) onUser({ ...user, hasPassword: true });
    } catch (error) {
      const code = errorCode(error);
      setPasswordError(
        code === "invalid_password"
          ? t("That password is not correct.")
          : code === "weak_password"
            ? t("Use at least 8 characters.")
            : t("Your password could not be changed."),
      );
    } finally {
      setPasswordBusy(false);
    }
  };

  const addPasskey = async () => {
    setPasskeyBusy(true);
    setPasskeyStatus("");
    try {
      const { startRegistration } = await import("@simplewebauthn/browser");
      const start = await api("auth/passkey/register/options", { method: "POST" });
      const response = await startRegistration({ optionsJSON: start.options });
      const result = await api("auth/passkey/register", {
        method: "POST",
        body: JSON.stringify({ flowId: start.flowId, response }),
      });
      if (result?.user) onUser(result.user as DashboardUser);
      setPasskeyStatus(t("Passkey added."));
    } catch (error: any) {
      const code = errorCode(error);
      console.warn("passkey registration failed", {
        name: error?.name,
        message: error?.message,
        code,
      });
      setPasskeyStatus(
        error?.name === "NotAllowedError" || error?.name === "AbortError"
          ? t("Passkey registration was cancelled.")
          : error?.name === "InvalidStateError"
            ? t("A passkey already exists for this account on this device. Remove it in your password manager, then try again.")
            : error?.name === "SecurityError"
              ? t("This address cannot create a passkey. Open the dashboard on its public HTTPS address.")
              : error?.name === "NotSupportedError"
                ? t("This device or browser does not support passkeys.")
                : code === "challenge_expired"
                  ? t("The passkey request expired. Try again.")
                  : code === "too_many_passkeys"
                    ? t("This account already has the maximum number of passkeys.")
                    : t("Passkey registration failed."),
      );
    } finally {
      setPasskeyBusy(false);
    }
  };

  const deletePasskey = async (id: string) => {
    if (!window.confirm(t("Remove this passkey? You will need another way to sign in."))) return;
    setPasskeyBusy(true);
    setPasskeyStatus("");
    try {
      const result = await api(`auth/passkey/${encodeURIComponent(id)}`, { method: "DELETE" });
      if (result?.user) onUser(result.user as DashboardUser);
      setPasskeyStatus(t("Passkey removed."));
    } catch {
      setPasskeyStatus(t("The passkey could not be removed."));
    } finally {
      setPasskeyBusy(false);
    }
  };

  const displayName = user?.name?.trim() || user?.email || t("Administrator");

  return (
    <>
      <section className="panel account-summary">
        <span className="account-summary-avatar" aria-hidden="true">
          {accountInitials(user?.name, user?.email)}
        </span>
        <div>
          <span className="eyebrow">{t(PAGE_TITLES[page])}</span>
          <h2>{displayName}</h2>
          <p className="muted">
            {user?.email && <span>{user.email} · </span>}
            <span className="badge">{role === "member" ? t("Member") : t("Administrator")}</span>
            {user?.createdAt ? <span className="muted"> · {t("Account created {date}", { date: date(user.createdAt) })}</span> : null}
          </p>
        </div>
      </section>

      {demo && (
        <div className="panel" role="status">
          <p className="muted">{t("The demo instance is read-only. Account changes are disabled.")}</p>
        </div>
      )}

      {tokenSession && (
        <section className="panel">
          <h2>{t("No account yet")}</h2>
          <p className="muted">
            {t("This dashboard is signed in with the administrator token. Create your own administrator account to get an email, a password and passkeys, without losing any configuration or history.")}
          </p>
          <button className="btn primary" type="button" onClick={onOpenUsers}>
            {t("Open the Users panel")}
          </button>
        </section>
      )}

      {!demo && !tokenSession && user && (
        <>
          {page === "account" && (
          <section className="panel" aria-labelledby="account-profile-title">
            <div className="section-split-header">
              <div>
                <h2 id="account-profile-title" className="account-section-title"><PersonIcon /> {t("Profile")}</h2>
                <p className="muted">{t("Your name and the email used to sign in and receive notifications.")}</p>
              </div>
            </div>
            <form onSubmit={saveProfile}>
              <div className="form-grid">
                <label className="control-field">
                  <span className="control-label">{t("Name")}</span>
                  <input
                    autoComplete="name"
                    value={name}
                    disabled={profileBusy}
                    onChange={(event) => setName(event.target.value)}
                  />
                </label>
                <label className="control-field">
                  <span className="control-label">{t("Email")}</span>
                  <input
                    type="email"
                    autoComplete="email"
                    required
                    value={email}
                    disabled={profileBusy}
                    onChange={(event) => setEmail(event.target.value)}
                  />
                </label>
                {emailChanged && user.hasPassword && (
                  <label className="control-field">
                    <span className="control-label">{t("Current password")}</span>
                    <input
                      type="password"
                      autoComplete="current-password"
                      required
                      value={profilePassword}
                      disabled={profileBusy}
                      onChange={(event) => setProfilePassword(event.target.value)}
                    />
                    <span className="field-help">{t("Confirm your password to change the address used to sign in.")}</span>
                  </label>
                )}
              </div>
              {emailChanged && user.hasPassword && (
                <p className="field-help">{t("Changing your email requires your current password.")}</p>
              )}
              {profileError && <div className="error" role="alert">{profileError}</div>}
              {profileStatus && <div className="notice" role="status">{profileStatus}</div>}
              <div className="inline account-actions">
                <button className="btn primary" type="submit" disabled={profileBusy}>
                  {profileBusy ? t("Saving…") : t("Save profile")}
                </button>
              </div>
            </form>
          </section>
          )}

          {page === "notifications" && (
          <section className="panel" aria-labelledby="account-emails-title">
            <div className="section-split-header">
              <div>
                <h2 id="account-emails-title" className="account-section-title"><MailIcon /> {t("Email preferences")}</h2>
                <p className="muted">
                  {t("Optional updates about your account. Account, security and billing emails are always sent.")}
                </p>
              </div>
            </div>
            <label className="inline">
              <input
                type="checkbox"
                checked={user.allEmails !== false}
                disabled={tipsBusy || readOnly}
                onChange={(event) => void saveAllEmails(event.target.checked)}
              />
              <span>{t("Send me optional MultiVibe emails")}</span>
            </label>
            <p className="field-help">
              {t("Master switch: product tips, usage recaps and subscription offers all at once. Password, invitation and billing emails are always sent.")}
            </p>
            <label className="inline">
              <input
                type="checkbox"
                checked={user.allEmails !== false && user.productTips !== false}
                disabled={tipsBusy || readOnly || user.allEmails === false}
                onChange={(event) => void saveProductTips(event.target.checked)}
              />
              <span>{t("Send me product tips and onboarding guidance")}</span>
            </label>
            <p className="field-help">
              {t("Occasional tips that help you discover providers, API keys and features.")}
            </p>
            <label className="inline">
              <input
                type="checkbox"
                checked={user.allEmails !== false && user.weeklyRecap !== false}
                disabled={tipsBusy || readOnly || user.allEmails === false}
                onChange={(event) => void saveWeeklyRecap(event.target.checked)}
              />
              <span>{t("Send me weekly and yearly usage recaps")}</span>
            </label>
            <p className="field-help">
              {t("Requests, tokens and spend for the last seven days, every Sunday at 18:00, plus a year in review on December 24.")}
            </p>
            <label className="inline">
              <input
                type="checkbox"
                checked={user.allEmails !== false && user.subscriptionOffers !== false}
                disabled={tipsBusy || readOnly || user.allEmails === false}
                onChange={(event) => void saveSubscriptionOffers(event.target.checked)}
              />
              <span>{t("Send me subscription offers and plan suggestions")}</span>
            </label>
            <p className="field-help">
              {t("A monthly Monday-morning estimate of what a workspace plan would have saved on your usage.")}
            </p>
            {tipsError && <div className="error" role="alert">{tipsError}</div>}
            {tipsStatus && <div className="notice" role="status">{tipsStatus}</div>}
          </section>
          )}

          {page === "security" && (
          <>
          <section className="panel" aria-labelledby="account-password-title">
            <div className="section-split-header">
              <div>
                <h2 id="account-password-title" className="account-section-title"><LockIcon /> {user.hasPassword ? t("Password") : t("Set a password")}</h2>
                <p className="muted">
                  {user.hasPassword
                    ? t("Use at least 8 characters. Changing it signs in with the new password from now on.")
                    : t("This account signs in with passkeys only. Set a password to keep a fallback.")}
                </p>
              </div>
            </div>
            <form onSubmit={savePassword}>
              <div className="form-grid">
                {user.hasPassword && (
                  <label className="control-field">
                    <span className="control-label">{t("Current password")}</span>
                    <input
                      type="password"
                      autoComplete="current-password"
                      required
                      value={currentPassword}
                      disabled={passwordBusy}
                      onChange={(event) => setCurrentPassword(event.target.value)}
                    />
                  </label>
                )}
                <label className="control-field">
                  <span className="control-label">{t("New password")}</span>
                  <input
                    type="password"
                    autoComplete="new-password"
                    required
                    minLength={8}
                    value={nextPassword}
                    disabled={passwordBusy}
                    onChange={(event) => setNextPassword(event.target.value)}
                  />
                </label>
                <label className="control-field">
                  <span className="control-label">{t("Confirm password")}</span>
                  <input
                    type="password"
                    autoComplete="new-password"
                    required
                    minLength={8}
                    value={confirmPassword}
                    disabled={passwordBusy}
                    onChange={(event) => setConfirmPassword(event.target.value)}
                  />
                </label>
              </div>
              {passwordError && <div className="error" role="alert">{passwordError}</div>}
              {passwordStatus && <div className="notice" role="status">{passwordStatus}</div>}
              <div className="inline account-actions">
                <button className="btn primary" type="submit" disabled={passwordBusy}>
                  {passwordBusy ? t("Saving…") : t("Change password")}
                </button>
              </div>
            </form>
          </section>

          <section className="panel" aria-labelledby="account-passkeys-title">
            <div className="section-split-header">
              <div>
                <h2 id="account-passkeys-title" className="account-section-title"><KeyIcon /> {t("Passkeys")}</h2>
                <p className="muted">{t("Sign in without a password on this device. Each passkey is tied to a browser or security key.")}</p>
              </div>
              {passkeysSupported && (
                <button className="btn secondary" type="button" disabled={passkeyBusy} onClick={() => void addPasskey()}>
                  {passkeyBusy ? t("Adding passkey…") : t("Add passkey")}
                </button>
              )}
            </div>
            {!passkeysSupported && (
              <p className="muted">
                {t("Passkeys need the dashboard on localhost or an HTTPS domain.")}
                {passkeyLocalhostUrl && <> <a href={passkeyLocalhostUrl}>{t("Open on localhost")}</a></>}
              </p>
            )}
            {user.passkeys.length === 0 ? (
              <div className="compact-empty-state">
                <strong>{t("No passkeys yet")}</strong>
                <span>{passkeysSupported ? t("Add one to sign in with your fingerprint, face or a security key.") : t("Add one from an address that supports passkeys.")}</span>
              </div>
            ) : (
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>{t("Passkey")}</th>
                      <th>{t("Created")}</th>
                      <th>{t("Last used")}</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {user.passkeys.map((passkey) => (
                      <tr key={passkey.id}>
                        <td>
                          <strong>{passkey.name || t("Passkey")}</strong>
                        </td>
                        <td>{date(passkey.createdAt)}</td>
                        <td>{passkey.lastUsedAt ? date(passkey.lastUsedAt) : t("Never")}</td>
                        <td>
                          <button
                            className="btn ghost"
                            type="button"
                            disabled={passkeyBusy}
                            onClick={() => void deletePasskey(passkey.id)}
                          >
                            {t("Remove")}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {passkeyStatus && <p className="muted" role="status">{passkeyStatus}</p>}
          </section>
          </>
          )}
        </>
      )}

      {page === "privacy" && role !== "member" && (
        <section className="panel" aria-labelledby="account-privacy-title">
          <div className="section-split-header">
            <div>
              <h2 id="account-privacy-title" className="account-section-title"><ShareIcon /> {t("Anonymous sharing")}</h2>
              <p className="muted">
                {t("What this workspace reports about model usage. Prompts and responses are never shared.")}
              </p>
            </div>
          </div>
          <div className="account-sharing">
            <label className="inline" htmlFor="anonymous-usage-sharing-enabled">
              <input
                id="anonymous-usage-sharing-enabled"
                type="checkbox"
                checked={settings.anonymousUsageSharingEnabled !== false}
                disabled={sharingBusy || readOnly}
                aria-describedby="anonymous-usage-sharing-description"
                onChange={(event) => void saveSharing("usage", event.target.checked)}
              />
              <span>{t("Share anonymous demand")}</span>
            </label>
            <p id="anonymous-usage-sharing-description" className="field-help">
              {t("Anonymous daily totals. No prompts or responses. Turning off deletes unsent data.")}
            </p>
            <label className="inline" htmlFor="community-benchmarks-sharing-enabled">
              <input
                id="community-benchmarks-sharing-enabled"
                type="checkbox"
                checked={settings.communityBenchmarksSharingEnabled === true}
                disabled={sharingBusy || readOnly}
                aria-describedby="community-benchmarks-description"
                onChange={(event) => void saveSharing("benchmarks", event.target.checked)}
              />
              <span>{t("Share community benchmarks")} <small className="muted">{t("(off by default)")}</small></span>
            </label>
            <p id="community-benchmarks-description" className="field-help">
              {t("One daily aggregate per machine: models, requests, tokens, latency and hardware profile. Never prompts, responses, names or identifiers.")}
            </p>
            <details className="account-sharing-details">
              <summary>{t("Privacy details")}</summary>
              <p className="muted">
                {t("MultiVibe shares only anonymous daily model usage totals—never your prompts, responses, or personal data.")}
              </p>
              <p className="muted">
                {t("Off by default. When enabled, MultiVibe reports one daily aggregate for this machine: the model IDs you ran locally, request and token counts, latency and time-to-first-token distributions, the context sizes you used, plus already-measured synthetic runtime benchmark results. It never includes prompts, responses, project or account names, host names, serial numbers or an installation identifier. Your machine is reduced to a public hardware profile before anything is stored, and results are published only in aggregate.")}
              </p>
            </details>
          </div>
          {sharingError && <div className="error" role="alert">{sharingError}</div>}
          {sharingStatus && <div className="notice" role="status">{sharingStatus}</div>}
        </section>
      )}
    </>
  );
}
