import fs from "node:fs/promises";
import path from "node:path";

/**
 * Dashboard-managed email settings.
 *
 * The file sits next to `accounts.json` with mode 0600 and is never part of the
 * account store: anything stored there can be exported to an admin, these
 * values (OAuth client secret, refresh token) must not be. The dashboard only
 * ever receives the masked view from `notificationCredentialsView`.
 */

export type NotificationProvider = "smtp" | "gmail";

export type GmailCredentials = {
  clientId?: string;
  /** Secret. Write-only through the API; never returned. */
  clientSecret?: string;
  /** Issued by Google after the admin approves the consent screen. */
  refreshToken?: string;
  /** Mailbox that granted access, for display and the default sender. */
  account?: string;
  connectedAt?: number;
  /** Last OAuth failure, sanitized, to explain an expired connection. */
  lastError?: string;
};

/** One in-flight consent flow; `state` is single use and short lived. */
export type PendingGoogleAuth = {
  state: string;
  /** The exact URI sent to Google; the token exchange must repeat it. */
  redirectUri: string;
  createdAt: number;
};

export type NotificationCredentials = {
  version: 1;
  provider: NotificationProvider;
  enabled: boolean;
  /** Optional display sender, e.g. `MultiVibe <no-reply@example.com>`. */
  from?: string;
  replyTo?: string;
  gmail?: GmailCredentials;
  pendingGoogle?: PendingGoogleAuth;
  updatedAt?: number;
};

/** JSON-safe view returned to the dashboard: no secret, no refresh token. */
export type NotificationCredentialsView = {
  version: 1;
  provider: NotificationProvider;
  enabled: boolean;
  from?: string;
  replyTo?: string;
  gmail: {
    clientId?: string;
    hasClientSecret: boolean;
    hasRefreshToken: boolean;
    account?: string;
    connectedAt?: number;
    lastError?: string;
  };
  pendingGoogle: boolean;
  updatedAt?: number;
};

export const GOOGLE_AUTH_PENDING_TTL_MS = 15 * 60 * 1000;

function optionalString(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}

function optionalTime(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

export function normalizeNotificationCredentials(
  input: unknown,
): NotificationCredentials | null {
  if (!input || typeof input !== "object") return null;
  const raw = input as Record<string, unknown>;
  if (raw.version !== 1) return null;
  const provider: NotificationProvider = raw.provider === "gmail" ? "gmail" : "smtp";
  const gmailRaw =
    raw.gmail && typeof raw.gmail === "object"
      ? (raw.gmail as Record<string, unknown>)
      : undefined;
  const pendingRaw =
    raw.pendingGoogle && typeof raw.pendingGoogle === "object"
      ? (raw.pendingGoogle as Record<string, unknown>)
      : undefined;
  const pendingState = optionalString(pendingRaw?.state, 200);
  const pendingRedirect = optionalString(pendingRaw?.redirectUri, 2_000);
  const pendingCreated = optionalTime(pendingRaw?.createdAt);

  return {
    version: 1,
    provider,
    enabled: raw.enabled === true,
    from: optionalString(raw.from, 320),
    replyTo: optionalString(raw.replyTo, 320),
    ...(gmailRaw
      ? {
          gmail: {
            clientId: optionalString(gmailRaw.clientId, 300),
            clientSecret: optionalString(gmailRaw.clientSecret, 300),
            refreshToken: optionalString(gmailRaw.refreshToken, 2_000),
            account: optionalString(gmailRaw.account, 320),
            connectedAt: optionalTime(gmailRaw.connectedAt),
            lastError: optionalString(gmailRaw.lastError, 500),
          },
        }
      : {}),
    ...(pendingState && pendingRedirect && pendingCreated
      ? {
          pendingGoogle: {
            state: pendingState,
            redirectUri: pendingRedirect,
            createdAt: pendingCreated,
          },
        }
      : {}),
    updatedAt: optionalTime(raw.updatedAt),
  };
}

export async function readNotificationCredentials(
  filePath: string,
): Promise<NotificationCredentials | null> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = normalizeNotificationCredentials(JSON.parse(raw));
    if (!parsed) {
      throw new Error(`Invalid notification credentials in ${filePath}`);
    }
    return parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function writeNotificationCredentials(
  filePath: string,
  credentials: NotificationCredentials,
): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(credentials, null, 2), {
    mode: 0o600,
  });
  await fs.rename(temporary, filePath);
  await fs.chmod(filePath, 0o600);
}

export function notificationCredentialsView(
  credentials: NotificationCredentials | null,
): NotificationCredentialsView {
  const gmail = credentials?.gmail;
  return {
    version: 1,
    provider: credentials?.provider ?? "smtp",
    enabled: credentials?.enabled === true,
    ...(credentials?.from ? { from: credentials.from } : {}),
    ...(credentials?.replyTo ? { replyTo: credentials.replyTo } : {}),
    gmail: {
      ...(gmail?.clientId ? { clientId: gmail.clientId } : {}),
      hasClientSecret: Boolean(gmail?.clientSecret),
      hasRefreshToken: Boolean(gmail?.refreshToken),
      ...(gmail?.account ? { account: gmail.account } : {}),
      ...(gmail?.connectedAt ? { connectedAt: gmail.connectedAt } : {}),
      ...(gmail?.lastError ? { lastError: gmail.lastError } : {}),
    },
    pendingGoogle: Boolean(credentials?.pendingGoogle),
    ...(credentials?.updatedAt ? { updatedAt: credentials.updatedAt } : {}),
  };
}
