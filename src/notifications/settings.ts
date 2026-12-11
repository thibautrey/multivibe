import {
  hasCompleteSmtpConfig,
  smtpConfigFromEnv,
  type SmtpConfig,
} from "./config.js";
import {
  readNotificationCredentials,
  type NotificationCredentials,
} from "./credentials.js";
import { normalizeEmailLocale, type EmailLocale } from "./i18n.js";

/**
 * Effective mail configuration.
 *
 * SMTP comes from the environment; Google Workspace comes from the 0600
 * credentials file written by the dashboard. The file wins when it names a
 * provider, so an admin can switch delivery without restarting the container.
 */
export type SmtpMailConfig = SmtpConfig & {
  kind?: "smtp";
  /** Instance language used to render this message; absent means English. */
  locale?: EmailLocale;
};

export type GmailMailConfig = {
  kind: "gmail";
  enabled: boolean;
  from: string;
  replyTo?: string;
  appUrl: string;
  /** Instance language used to render this message; absent means English. */
  locale?: EmailLocale;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  account?: string;
};

export type MailConfig = SmtpMailConfig | GmailMailConfig;

export function mailConfigKind(config: MailConfig): "smtp" | "gmail" {
  return config.kind === "gmail" ? "gmail" : "smtp";
}

export function hasCompleteMailConfig(config: MailConfig): boolean {
  if (config.kind === "gmail") {
    return Boolean(
      config.clientId && config.clientSecret && config.refreshToken && config.from,
    );
  }
  return hasCompleteSmtpConfig(config);
}

/**
 * The dashboard decides the provider and the sender. Enablement stays in the
 * file: turning notifications off must survive a restart, and it must be able
 * to override an SMTP relay configured for another purpose.
 */
/** Instance language read at send time, so an admin change applies at once. */
export type MailLocaleLoader = () => Promise<EmailLocale | undefined>;

/**
 * Read the instance language from whatever backs the admin setting. A store
 * that is unavailable or names an unknown language must not block an email:
 * fall back to English, the source language of every template.
 */
export async function resolveEmailLocale(
  loadLocale?: MailLocaleLoader,
): Promise<EmailLocale> {
  if (!loadLocale) return "en";
  try {
    return normalizeEmailLocale(await loadLocale()) ?? "en";
  } catch {
    return "en";
  }
}

export function mailConfigFromCredentials(
  credentials: NotificationCredentials,
  env: SmtpConfig,
  appUrl: string,
  locale: EmailLocale = "en",
): MailConfig {
  if (!credentials.enabled) {
    return { ...env, kind: "smtp", enabled: false, appUrl, locale };
  }
  if (credentials.provider !== "gmail") {
    // The file is the switch: an admin can turn SMTP delivery on or off from
    // the dashboard without editing the container environment.
    return { ...env, kind: "smtp", appUrl, enabled: credentials.enabled, locale };
  }
  const gmail = credentials.gmail ?? {};
  const account = gmail.account;
  const from = credentials.from || (account ? `MultiVibe <${account}>` : "");
  return {
    kind: "gmail",
    enabled: true,
    from,
    ...(credentials.replyTo ? { replyTo: credentials.replyTo } : {}),
    appUrl,
    locale,
    clientId: gmail.clientId ?? "",
    clientSecret: gmail.clientSecret ?? "",
    refreshToken: gmail.refreshToken ?? "",
    ...(account ? { account } : {}),
  };
}

export async function resolveMailConfig(input: {
  credentialsPath: string;
  appUrl?: string;
  /** Injectable for tests; production reads `process.env`. */
  env?: SmtpConfig;
  /**
   * Instance language for the rendered email. Read on every send so an
   * administrator switching the instance to French applies to the next email
   * without a restart.
   */
  loadLocale?: MailLocaleLoader;
}): Promise<MailConfig> {
  const env = input.env ?? smtpConfigFromEnv();
  const appUrl = input.appUrl ?? env.appUrl;
  const locale = await resolveEmailLocale(input.loadLocale);
  let credentials: NotificationCredentials | null = null;
  try {
    credentials = await readNotificationCredentials(input.credentialsPath);
  } catch {
    // A corrupt file must not break account emails: fall back to SMTP.
    credentials = null;
  }
  if (!credentials) return { ...env, kind: "smtp", appUrl, locale };
  return mailConfigFromCredentials(credentials, env, appUrl, locale);
}

/** Remove every identifier and secret the current provider knows about. */
export function redactMailSecrets(text: string, config: MailConfig): string {
  const secrets =
    config.kind === "gmail"
      ? [config.clientSecret, config.refreshToken, config.clientId]
      : [config.password, config.user];
  let redacted = text;
  for (const secret of secrets) {
    if (secret) redacted = redacted.split(secret).join("[redacted]");
  }
  return redacted;
}
