import React, { useEffect, useMemo, useState } from "react";
import { ApiError } from "../../lib/api";
import { LOCALE_LABELS, useT, type Locale } from "../../i18n";
import type { DashboardEmailNotifications, DashboardNotificationDelivery } from "../../types";

type Api = (path: string, init?: RequestInit) => Promise<any>;

type Props = { api: Api };

/** Settings cards are split into one section per delivery concern. */
type EmailSection = "delivery" | "language" | "google" | "smtp" | "sent";

/**
 * Human labels for the delivery history. Unknown event types fall back to the
 * raw type, so a new email template still appears without a UI change.
 */
const EMAIL_TYPE_LABELS: Record<string, string> = {
  balance_low: "Balance low",
  topup_succeeded: "Top-up credited",
  credit_added: "Credit added",
  test_email: "Test email",
  spend_limit_reached: "Spend limit reached",
  onboarding_connect_provider: "Onboarding · providers",
  onboarding_create_api_key: "Onboarding · API key",
  onboarding_first_request: "Onboarding · first request",
  onboarding_explore_features: "Onboarding · features",
  weekly_digest: "Weekly recap",
  subscription_offer: "Subscription offer",
  yearly_recap: "Year in review",
  member_invite: "Member invitation",
  password_reset: "Password reset",
};

const SKIP_REASON_LABELS: Record<string, string> = {
  disabled: "Notifications are disabled.",
  incomplete_config: "Configuration is incomplete.",
  missing_email: "No valid address.",
  user_not_found: "Account not found.",
};

type Draft = {
  provider: "smtp" | "gmail";
  enabled: boolean;
  from: string;
  replyTo: string;
  clientId: string;
  clientSecret: string;
};

const EMPTY: Draft = {
  provider: "smtp",
  enabled: false,
  from: "",
  replyTo: "",
  clientId: "",
  clientSecret: "",
};

const GOOGLE_CONSOLE_URL = "https://console.cloud.google.com/apis/credentials";
const GMAIL_API_URL = "https://console.cloud.google.com/apis/library/gmail.googleapis.com";

function draftFrom(data: DashboardEmailNotifications | null): Draft {
  if (!data) return EMPTY;
  return {
    provider: data.provider,
    enabled: data.enabled,
    from: data.from ?? "",
    replyTo: data.replyTo ?? "",
    clientId: data.gmail.clientId ?? "",
    clientSecret: "",
  };
}

function errorText(error: unknown, tr: (key: string) => string): string {
  if (error instanceof ApiError) {
    try {
      const parsed = JSON.parse(error.message) as { error?: string; message?: string };
      const code = parsed.error ?? parsed.message;
      if (code === "invalid_from") return tr("Use an address such as alerts@example.com.");
      if (code === "invalid_reply_to") return tr("Use an address such as support@example.com.");
      if (code === "invalid_provider") return tr("Choose a delivery provider.");
      if (code === "invalid_client_id") return tr("That Google client id looks too short.");
      if (code === "gmail_not_configured") {
        return tr("Save the Google client id and secret before connecting.");
      }
      if (code === "missing_recipient") {
        return tr("Enter an address for the test email.");
      }
      if (code === "forbidden") return tr("Only an administrator can change email delivery.");
      if (parsed.message) return parsed.message;
    } catch {
      if (error.message) return error.message;
    }
    return `${error.status}`;
  }
  return error instanceof Error && error.message ? error.message : tr("Something went wrong.");
}

function formatDate(value: number | undefined, locale: string): string {
  if (!value) return "";
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(value));
}

/**
 * Admin-only email delivery settings.
 *
 * SMTP is configured by the host environment; this panel adds a dashboard
 * alternative: connect a Google Workspace mailbox with OAuth so the instance
 * can send from its own address without storing an app password. The client
 * secret and the refresh token never come back from the API.
 */
export function EmailTab({ api }: Props) {
  const tr = useT();
  const [data, setData] = useState<DashboardEmailNotifications | null>(null);
  const [draft, setDraft] = useState<Draft>(EMPTY);
  // Instance language for outgoing email: the admin sets it once here and every
  // template renders in it, English being the source language.
  const [language, setLanguage] = useState<Locale>("en");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [copied, setCopied] = useState(false);
  const [testTo, setTestTo] = useState("");
  const [section, setSection] = useState<EmailSection>("delivery");
  const [deliveries, setDeliveries] = useState<DashboardNotificationDelivery[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);

  const loadHistory = async () => {
    setLoadingHistory(true);
    try {
      const response = await api("notifications/deliveries?limit=50");
      setDeliveries((response?.deliveries ?? []) as DashboardNotificationDelivery[]);
    } catch {
      // The history is a convenience: never block the settings on it.
    } finally {
      setLoadingHistory(false);
    }
  };

  const load = async () => {
    setLoading(true);
    try {
      const [response] = await Promise.all([api("notifications"), loadHistory()]);
      const next = (response?.notifications ?? null) as DashboardEmailNotifications | null;
      setData(next);
      setDraft(draftFrom(next));
      setLanguage(next?.language?.current ?? "en");
      setError("");
    } catch (err) {
      setError(errorText(err, tr));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    // The Google callback returns with a result in the URL. Apply it after the
    // settings load, which clears the error state, and strip it once.
    const params = new URLSearchParams(window.location.search);
    const google = params.get("google");
    const reason = params.get("reason");
    if (google) {
      params.delete("google");
      params.delete("reason");
      const next = `${window.location.pathname}${params.toString() ? `?${params}` : ""}${window.location.hash}`;
      window.history.replaceState({}, "", next);
      // The result belongs to the Google section, not the delivery form.
      setSection("google");
    }
    void load().then(() => {
      if (!google) return;
      if (google === "connected") {
        setNotice(tr("Google mailbox connected."));
        return;
      }
      const reasons: Record<string, string> = {
        state: tr("The connection request expired or was not started from this dashboard."),
        expired: tr("The connection request expired. Start again."),
        denied: tr("Google access was declined."),
        missing_code: tr("Google did not return an authorization code."),
        gmail_not_configured: tr("The Google client id and secret are missing."),
        exchange: tr("Google refused the token exchange. Check the client id, secret and redirect URI."),
      };
      setError(reason ? reasons[reason] ?? tr("The Google connection failed.") : tr("The Google connection failed."));
    });
  }, []);

  useEffect(() => {
    // Default the test recipient to the mailbox that will send, once known.
    const account = data?.gmail.account;
    if (account) setTestTo((current) => (current.trim() ? current : account));
  }, [data?.gmail.account]);

  const connected = Boolean(data?.gmail.hasRefreshToken);
  const ready = data?.effective.ready === true;
  const redirectUri = data?.redirectUri ?? "";
  const locale = document.documentElement.lang || "en";

  const savedLanguage = data?.language?.current ?? "en";

  const dirty = useMemo(() => {
    const base = draftFrom(data);
    return (
      base.provider !== draft.provider ||
      base.enabled !== draft.enabled ||
      base.from !== draft.from ||
      base.replyTo !== draft.replyTo ||
      base.clientId !== draft.clientId ||
      savedLanguage !== language ||
      draft.clientSecret.trim().length > 0
    );
  }, [data, draft, language, savedLanguage]);

  const save = async (options: { quiet?: boolean } = {}): Promise<boolean> => {
    setBusy("save");
    setError("");
    if (!options.quiet) setNotice("");
    try {
      const response = await api("notifications", {
        method: "PUT",
        body: JSON.stringify({
          provider: draft.provider,
          enabled: draft.enabled,
          from: draft.from,
          replyTo: draft.replyTo,
          ...(savedLanguage !== language ? { language } : {}),
          gmail: {
            clientId: draft.clientId,
            // An empty secret keeps the stored one; the field is write-only.
            ...(draft.clientSecret.trim() ? { clientSecret: draft.clientSecret.trim() } : {}),
          },
        }),
      });
      const next = (response?.notifications ?? null) as DashboardEmailNotifications | null;
      setData(next);
      setDraft(draftFrom(next));
      setLanguage(next?.language?.current ?? "en");
      if (!options.quiet) setNotice(tr("Email settings saved."));
      return true;
    } catch (err) {
      setError(errorText(err, tr));
      return false;
    } finally {
      setBusy("");
    }
  };

  const connect = async () => {
    if (dirty && !(await save({ quiet: true }))) return;
    setBusy("connect");
    setError("");
    try {
      const response = await api("notifications/google/start", {
        method: "POST",
        body: JSON.stringify({}),
      });
      const url = String(response?.url ?? "");
      if (!url) throw new Error(tr("Google did not return a consent URL."));
      window.location.assign(url);
    } catch (err) {
      setError(errorText(err, tr));
      setBusy("");
    }
  };

  const disconnect = async () => {
    setBusy("disconnect");
    setError("");
    try {
      const response = await api("notifications/gmail", { method: "DELETE" });
      const next = (response?.notifications ?? null) as DashboardEmailNotifications | null;
      setData(next);
      setDraft(draftFrom(next));
      setNotice(tr("Google mailbox disconnected. Delivery falls back to SMTP."));
    } catch (err) {
      setError(errorText(err, tr));
    } finally {
      setBusy("");
    }
  };

  const sendTest = async () => {
    // Test what is saved, so an unsaved draft cannot mask a broken config.
    if (dirty && !(await save({ quiet: true }))) return;
    setBusy("test");
    setError("");
    setNotice("");
    try {
      const response = await api("notifications/test", {
        method: "POST",
        body: JSON.stringify(testTo.trim() ? { to: testTo.trim() } : {}),
      });
      const result = response?.result ?? {};
      if (result.status === "sent") {
        setNotice(tr("Test email sent to {email}.", { email: String(result.to ?? "") }));
      } else if (result.status === "skipped") {
        const reason = String(result.reason ?? "");
        setError(
          reason === "disabled"
            ? tr("Email notifications are disabled.")
            : reason === "incomplete_config"
              ? tr("Delivery is not configured yet.")
              : tr("No recipient address is available."),
        );
      } else {
        setError(String(result.error ?? tr("The test email failed.")));
      }
    } catch (err) {
      setError(errorText(err, tr));
    } finally {
      setBusy("");
    }
  };

  const copyRedirect = async () => {
    try {
      await navigator.clipboard.writeText(redirectUri);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setError(tr("Copy failed. Select the address and copy it manually."));
    }
  };

  const providerLabel =
    data?.provider === "gmail" ? tr("Google Workspace") : tr("SMTP (environment)");
  const mailbox = data?.gmail.account ?? tr("None");
  const sections: Array<{ id: EmailSection; label: string; description: string }> = [
    {
      id: "delivery",
      label: tr("Delivery settings"),
      description: ready ? tr("Ready") : tr("Needs setup"),
    },
    {
      id: "language",
      label: tr("Email language"),
      description: LOCALE_LABELS[data?.language?.current ?? "en"],
    },
    {
      id: "google",
      label: tr("Google Workspace mailbox"),
      description: connected ? tr("Connected") : tr("Not connected"),
    },
    {
      id: "smtp",
      label: tr("SMTP relay"),
      description: data?.smtp.configured ? tr("Configured") : tr("Not configured"),
    },
    {
      id: "sent",
      label: tr("Sent emails"),
      description: deliveries.length
        ? deliveries.length === 1
          ? tr("1 attempt")
          : tr("{count} attempts", { count: deliveries.length })
        : tr("None"),
    },
  ];

  return (
    <div className="tab-stack email-settings">
      <section className="panel">
        <div className="section-split-header">
          <div>
            <h2>{tr("Email notifications")}</h2>
            <p className="muted">
              {tr("Send low-balance, top-up and spend-limit emails from your own mailbox. SMTP comes from the host environment; a Google Workspace mailbox can be connected here.")}
            </p>
          </div>
          <button className="btn secondary" type="button" disabled={loading || Boolean(busy)} onClick={() => void load()}>
            {loading ? tr("Refreshing…") : tr("Refresh")}
          </button>
        </div>

        {error && <div className="error">{error}</div>}
        {notice && <div className="notice">{notice}</div>}

        <div className="form-grid">
          <div className="control-field">
            <span className="control-label">{tr("Delivery")}</span>
            <span className="badge">{providerLabel}</span>
          </div>
          <div className="control-field">
            <span className="control-label">{tr("Mailbox")}</span>
            <span className="badge">{mailbox}</span>
          </div>
          <div className="control-field">
            <span className="control-label">{tr("Status")}</span>
            {ready ? (
              <span className="badge badge-live">{tr("Ready")}</span>
            ) : (
              <span className="badge badge-warn">{tr("Needs setup")}</span>
            )}
          </div>
        </div>
      </section>

      <div className="alias-tabs email-settings-tabs" role="tablist" aria-label={tr("Email settings sections")}>
        {sections.map((entry) => (
          <button
            key={entry.id}
            className={`alias-tab${section === entry.id ? " active" : ""}`}
            type="button"
            role="tab"
            id={`email-settings-tab-${entry.id}`}
            aria-selected={section === entry.id}
            aria-controls={`email-settings-panel-${entry.id}`}
            onClick={() => setSection(entry.id)}
          >
            <span className="alias-tab-label">{entry.label}</span>
            <span className="alias-tab-description">{entry.description}</span>
          </button>
        ))}
      </div>

      {section === "delivery" && (
        <section
          className="panel"
          role="tabpanel"
          id="email-settings-panel-delivery"
          aria-labelledby="email-settings-tab-delivery"
        >
          <div className="section-split-header">
            <div>
              <h2>{tr("Delivery settings")}</h2>
              <p className="muted">
                {tr("Choose where account emails come from. The sender must be an address your provider is allowed to send for.")}
              </p>
            </div>
            <label className="switch-field">
              <input
                type="checkbox"
                checked={draft.enabled}
                disabled={Boolean(busy)}
                onChange={(event) => setDraft((current) => ({ ...current, enabled: event.target.checked }))}
              />
              <span>{tr("Email notifications")}</span>
            </label>
          </div>

          <div className="form-grid">
            <label className="control-field">
              <span className="control-label">{tr("Provider")}</span>
              <select
                value={draft.provider}
                disabled={Boolean(busy)}
                onChange={(event) =>
                  setDraft((current) => ({ ...current, provider: event.target.value as Draft["provider"] }))
                }
              >
                <option value="smtp">{tr("SMTP (environment)")}</option>
                <option value="gmail">{tr("Google Workspace")}</option>
              </select>
            </label>
            <label className="control-field">
              <span className="control-label">{tr("Sender")}</span>
              <input
                value={draft.from}
                placeholder={data?.gmail.account ? `MultiVibe <${data.gmail.account}>` : "MultiVibe <no-reply@example.com>"}
                disabled={Boolean(busy)}
                onChange={(event) => setDraft((current) => ({ ...current, from: event.target.value }))}
              />
              <span className="field-help">{tr("Leave empty to use the connected mailbox address.")}</span>
            </label>
            <label className="control-field">
              <span className="control-label">{tr("Reply-to")}</span>
              <input
                value={draft.replyTo}
                placeholder="support@example.com"
                disabled={Boolean(busy)}
                onChange={(event) => setDraft((current) => ({ ...current, replyTo: event.target.value }))}
              />
              <span className="field-help">{tr("Optional. Members reply there instead of the sender.")}</span>
            </label>
            <label className="control-field">
              <span className="control-label">{tr("Test recipient")}</span>
              <input
                value={testTo}
                placeholder="you@example.com"
                autoComplete="off"
                disabled={Boolean(busy)}
                onChange={(event) => setTestTo(event.target.value)}
              />
              <span className="field-help">{tr("The test email is sent to this address.")}</span>
            </label>
          </div>

          <div className="inline">
            <button className="btn" type="button" disabled={Boolean(busy) || !dirty} onClick={() => void save()}>
              {busy === "save" ? tr("Saving…") : tr("Save settings")}
            </button>
            <button className="btn secondary" type="button" disabled={Boolean(busy)} onClick={() => void sendTest()}>
              {busy === "test" ? tr("Sending…") : tr("Send a test email")}
            </button>
          </div>
        </section>
      )}

      {section === "language" && (
        <section
          className="panel"
          role="tabpanel"
          id="email-settings-panel-language"
          aria-labelledby="email-settings-tab-language"
        >
          <div className="section-split-header">
            <div>
              <h2>{tr("Email language")}</h2>
              <p className="muted">
                {tr("Every account email is written in the language of this instance: balance alerts, recaps, invitations and password resets. English is the source language; French is a full translation.")}
              </p>
            </div>
          </div>

          <div className="form-grid">
            <label className="control-field">
              <span className="control-label">{tr("Language")}</span>
              <select
                value={language}
                disabled={Boolean(busy)}
                onChange={(event) => setLanguage(event.target.value as Locale)}
              >
                {(data?.language?.available ?? ["en", "fr"]).map((code) => (
                  <option key={code} value={code}>
                    {LOCALE_LABELS[code]}
                  </option>
                ))}
              </select>
              <span className="field-help">
                {tr("Applies to the next email sent, including the test email. Members still choose their own dashboard language.")}
              </span>
            </label>
          </div>

          <div className="inline">
            <button className="btn" type="button" disabled={Boolean(busy) || !dirty} onClick={() => void save()}>
              {busy === "save" ? tr("Saving…") : tr("Save settings")}
            </button>
            <button className="btn secondary" type="button" disabled={Boolean(busy)} onClick={() => void sendTest()}>
              {busy === "test" ? tr("Sending…") : tr("Send a test email")}
            </button>
          </div>
        </section>
      )}

      {section === "google" && (
        <section
          className="panel"
          role="tabpanel"
          id="email-settings-panel-google"
          aria-labelledby="email-settings-tab-google"
        >
          <div className="section-split-header">
            <div>
              <h2>{tr("Google Workspace mailbox")}</h2>
              <p className="muted">
                {tr("Authorize MultiVibe to send mail as your Google account. Only the send scope is requested; the mailbox stays unreadable.")}
              </p>
            </div>
            {connected ? (
              <span className="badge badge-live">{tr("Connected")}</span>
            ) : (
              <span className="badge">{tr("Not connected")}</span>
            )}
          </div>

          {connected && data?.gmail.account && (
            <p className="muted">
              {tr("Connected as {email}.", { email: data.gmail.account })}
              {data.gmail.connectedAt ? ` · ${formatDate(data.gmail.connectedAt, locale)}` : ""}
            </p>
          )}
          {data?.gmail.lastError && <div className="error">{data.gmail.lastError}</div>}

          <div className="form-grid">
            <label className="control-field">
              <span className="control-label">{tr("Google client id")}</span>
              <input
                value={draft.clientId}
                placeholder="…apps.googleusercontent.com"
                autoComplete="off"
                disabled={Boolean(busy)}
                onChange={(event) => setDraft((current) => ({ ...current, clientId: event.target.value }))}
              />
            </label>
            <label className="control-field">
              <span className="control-label">{tr("Google client secret")}</span>
              <input
                type="password"
                value={draft.clientSecret}
                placeholder={data?.gmail.hasClientSecret ? tr("Stored — leave empty to keep it") : tr("Paste the client secret")}
                autoComplete="new-password"
                disabled={Boolean(busy)}
                onChange={(event) => setDraft((current) => ({ ...current, clientSecret: event.target.value }))}
              />
              <span className="field-help">{tr("Write-only: the stored secret is never sent back to this page.")}</span>
            </label>
            <div className="control-field field-span">
              <span className="control-label">{tr("Authorized redirect URI")}</span>
              <input value={redirectUri} readOnly onFocus={(event) => event.currentTarget.select()} />
              <span className="field-help">
                {tr("Register this exact address in Google Cloud → Credentials → OAuth client → Authorized redirect URIs.")}
              </span>
            </div>
          </div>

          <div className="email-steps">
            <p className="field-help">
              {tr("1. Enable the Gmail API in the Google Cloud project.")}
              {" "}
              <a href={GMAIL_API_URL} target="_blank" rel="noreferrer">{tr("Open the Gmail API")}</a>
            </p>
            <p className="field-help">
              {tr("2. Create a Web application OAuth client and add the redirect URI above.")}
              {" "}
              <a href={GOOGLE_CONSOLE_URL} target="_blank" rel="noreferrer">{tr("Open Google credentials")}</a>
            </p>
            <p className="field-help">
              {tr("3. Save the client id and secret, then connect the mailbox and approve the send-only access.")}
            </p>
          </div>

          <div className="inline">
            <button
              className="btn"
              type="button"
              disabled={Boolean(busy) || !draft.clientId.trim() || !(data?.gmail.hasClientSecret || draft.clientSecret.trim())}
              onClick={() => void connect()}
            >
              {busy === "connect" ? tr("Opening Google…") : connected ? tr("Reconnect Google mailbox") : tr("Connect Google mailbox")}
            </button>
            <button className="btn ghost" type="button" disabled={Boolean(busy)} onClick={() => void copyRedirect()}>
              {copied ? tr("Copied") : tr("Copy redirect URI")}
            </button>
            {connected && (
              <button className="btn danger" type="button" disabled={Boolean(busy)} onClick={() => void disconnect()}>
                {busy === "disconnect" ? tr("Disconnecting…") : tr("Disconnect")}
              </button>
            )}
          </div>
        </section>
      )}

      {section === "smtp" && (
        <section
          className="panel"
          role="tabpanel"
          id="email-settings-panel-smtp"
          aria-labelledby="email-settings-tab-smtp"
        >
          <div className="section-split-header">
            <div>
              <h2>{tr("SMTP relay")}</h2>
              <p className="muted">
                {tr("An SMTP relay is configured on the host, never in the dashboard. Use it when the instance already sends mail through a provider.")}
              </p>
            </div>
            {data?.smtp.configured ? (
              <span className="badge badge-live">{tr("Configured")}</span>
            ) : (
              <span className="badge badge-warn">{tr("Not configured")}</span>
            )}
          </div>
          <div className="form-grid">
            <div className="control-field">
              <span className="control-label">{tr("Host")}</span>
              <span className="mono">{data?.smtp.host ?? "—"}</span>
            </div>
            <div className="control-field">
              <span className="control-label">{tr("Port")}</span>
              <span className="mono">{data?.smtp.port ?? "—"}</span>
            </div>
            <div className="control-field">
              <span className="control-label">{tr("Encryption")}</span>
              <span>{data?.smtp.secure ? tr("TLS") : tr("STARTTLS")}</span>
            </div>
            <div className="control-field">
              <span className="control-label">{tr("Environment switch")}</span>
              <span>{data?.smtp.enabled ? tr("On") : tr("Off")}</span>
            </div>
          </div>
          <p className="field-help">
            {tr("Set MULTIVIBE_SMTP_ENABLED, SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASSWORD and SMTP_FROM in the container environment, then restart it.")}
          </p>
        </section>
      )}

      {section === "sent" && (
        <section
          className="panel"
          role="tabpanel"
          id="email-settings-panel-sent"
          aria-labelledby="email-settings-tab-sent"
        >
          <div className="section-split-header">
            <div>
              <h2>{tr("Sent emails")}</h2>
              <p className="muted">
                {tr("Every attempt this instance made, newest first. Message bodies are never stored here.")}
              </p>
            </div>
            <button
              className="btn secondary"
              type="button"
              disabled={loadingHistory}
              onClick={() => void loadHistory()}
            >
              {loadingHistory ? tr("Refreshing…") : tr("Refresh")}
            </button>
          </div>
          {deliveries.length === 0 ? (
            <div className="compact-empty-state">
              <strong>{tr("No email sent yet.")}</strong>
              <span>{tr("Send a test email to confirm delivery, or wait for the first account notification.")}</span>
            </div>
          ) : (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>{tr("Sent at")}</th>
                    <th>{tr("Type")}</th>
                    <th>{tr("Recipient")}</th>
                    <th>{tr("Status")}</th>
                    <th>{tr("Detail")}</th>
                  </tr>
                </thead>
                <tbody>
                  {deliveries.map((entry) => (
                    <tr key={entry.id}>
                      <td className="mono">{formatDate(entry.at, locale)}</td>
                      <td>{tr(EMAIL_TYPE_LABELS[entry.type] ?? entry.type)}</td>
                      <td className="mono">{entry.to ?? "—"}</td>
                      <td>
                        <span
                          className={`badge ${
                            entry.status === "sent"
                              ? "badge-live"
                              : entry.status === "failed"
                                ? "badge-warn"
                                : ""
                          }`}
                        >
                          {entry.status === "sent"
                            ? tr("Sent")
                            : entry.status === "failed"
                              ? tr("Failed")
                              : tr("Skipped")}
                        </span>
                      </td>
                      <td className="email-delivery-detail">
                        {entry.status === "sent"
                          ? entry.provider === "gmail"
                            ? tr("Google Workspace")
                            : tr("SMTP (environment)")
                          : entry.status === "failed"
                            ? <span title={entry.error}>{entry.error}</span>
                            : entry.reason
                              ? tr(SKIP_REASON_LABELS[entry.reason] ?? entry.reason)
                              : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
