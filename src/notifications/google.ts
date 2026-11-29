import crypto from "node:crypto";
import type { EmailMessage, EmailTransportResult } from "./types.js";

/**
 * Google Workspace / Gmail delivery.
 *
 * The dashboard connects a mailbox with OAuth (scope `gmail.send` only) and
 * stores the refresh token; this module turns a rendered email into an RFC 822
 * message and hands it to the Gmail API. It talks to Google over plain `fetch`
 * so the service keeps a single, fakeable network dependency.
 */

export type GoogleFetch = (input: string, init?: RequestInit) => Promise<Response>;

export type GoogleDeps = {
  fetchImpl?: GoogleFetch;
  /** Injected in tests; production uses the global fetch. */
  now?: () => number;
};

export const GOOGLE_AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
export const GOOGLE_USERINFO_ENDPOINT = "https://openidconnect.googleapis.com/v1/userinfo";
export const GMAIL_SEND_ENDPOINT =
  "https://gmail.googleapis.com/gmail/v1/users/me/messages/send";
/** Least privilege: the app can send mail, never read the mailbox. */
export const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.send";
export const GOOGLE_SCOPES = [GMAIL_SCOPE, "openid", "email"];

const REQUEST_TIMEOUT_MS = 20_000;
const TOKEN_SAFETY_MS = 60_000;

function fetchImpl(deps: GoogleDeps): GoogleFetch {
  return deps.fetchImpl ?? fetch;
}

function now(deps: GoogleDeps): number {
  return deps.now ? deps.now() : Date.now();
}

/** Header values must never be able to add a header or a new MIME part. */
export function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
}

function encodeHeaderText(value: string): string {
  const clean = sanitizeHeaderValue(value);
  // eslint-disable-next-line no-control-regex
  return /^[\x20-\x7e]*$/.test(clean)
    ? clean
    : `=?UTF-8?B?${Buffer.from(clean, "utf8").toString("base64")}?=`;
}

/** `Name <mail@example.com>` → safe header value, quoting the display name. */
export function formatAddress(value: string): string {
  const clean = sanitizeHeaderValue(value);
  const match = clean.match(/^(.*?)\s*<([^<>]+)>$/);
  if (!match) return clean;
  const name = match[1].replace(/^"|"$/g, "").trim();
  const address = sanitizeHeaderValue(match[2]);
  if (!name) return `<${address}>`;
  const encoded = encodeHeaderText(name);
  // RFC 5322 phrases are atoms only; a display name with a space or a special
  // character must be a quoted-string instead.
  const needsQuotes =
    encoded === name && !/^[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~]+$/.test(name);
  return `${needsQuotes ? `"${name.replace(/(["\\])/g, "\\$1")}"` : encoded} <${address}>`;
}

/** Headers `buildMimeMessage` writes itself; extras may not shadow them. */
const RESERVED_MIME_HEADERS = new Set([
  "from",
  "to",
  "cc",
  "bcc",
  "reply-to",
  "subject",
  "date",
  "mime-version",
  "content-type",
  "content-transfer-encoding",
]);

function base64Lines(value: Buffer): string {
  return value
    .toString("base64")
    .replace(/(.{76})/g, "$1\r\n")
    .trimEnd();
}

/**
 * RFC 822 message with a text and an HTML alternative. Line endings are CRLF
 * as required by RFC 5322; bodies are base64 so no content can be mistaken for
 * a boundary or a header.
 */
export function buildMimeMessage(message: EmailMessage): string {
  const boundary = `multivibe-${crypto.randomBytes(12).toString("hex")}`;
  // Extra headers are allow-listed by shape and sanitized: an event template
  // may add `List-Unsubscribe`, never an arbitrary header from user input, and
  // never a duplicate of a header this function already writes.
  const extraHeaders = Object.entries(message.headers ?? {})
    .filter(
      ([name]) =>
        /^[A-Za-z0-9-]{1,64}$/.test(name) &&
        !RESERVED_MIME_HEADERS.has(name.toLowerCase()),
    )
    .map(([name, value]) => `${name}: ${sanitizeHeaderValue(String(value ?? ""))}`);
  const headers = [
    `From: ${formatAddress(message.from)}`,
    `To: ${formatAddress(message.to)}`,
    `Subject: ${encodeHeaderText(message.subject)}`,
    ...(message.replyTo ? [`Reply-To: ${formatAddress(message.replyTo)}`] : []),
    ...extraHeaders,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    `Date: ${new Date().toUTCString()}`,
  ];
  const body = [
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    base64Lines(Buffer.from(message.text, "utf8")),
    `--${boundary}`,
    'Content-Type: text/html; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    base64Lines(Buffer.from(message.html, "utf8")),
    `--${boundary}--`,
    "",
  ];
  return [...headers, "", ...body].join("\r\n");
}

/** base64url without padding, as the Gmail API expects for `raw`. */
export function encodeGmailRaw(mime: string): string {
  return Buffer.from(mime, "utf8").toString("base64url");
}

export class GoogleAuthError extends Error {
  constructor(
    message: string,
    readonly code: "invalid_grant" | "invalid_client" | "network" | "http",
  ) {
    super(message);
    this.name = "GoogleAuthError";
  }
}

export function googleAuthUrl(input: {
  clientId: string;
  redirectUri: string;
  state: string;
  loginHint?: string;
}): string {
  const url = new URL(GOOGLE_AUTH_ENDPOINT);
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", GOOGLE_SCOPES.join(" "));
  url.searchParams.set("state", input.state);
  // `offline` + `consent` forces a refresh token even on a re-connection.
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("include_granted_scopes", "true");
  if (input.loginHint) url.searchParams.set("login_hint", sanitizeHeaderValue(input.loginHint));
  return url.toString();
}

type TokenResponse = {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
};

async function readJson(response: Response): Promise<TokenResponse> {
  try {
    return (await response.json()) as TokenResponse;
  } catch {
    return {};
  }
}

function tokenError(payload: TokenResponse, status: number): GoogleAuthError {
  const code = payload.error === "invalid_grant"
    ? "invalid_grant"
    : payload.error === "invalid_client"
      ? "invalid_client"
      : "http";
  const description = sanitizeHeaderValue(payload.error_description ?? "");
  return new GoogleAuthError(
    code === "invalid_grant"
      ? "Google refused the stored authorization (invalid_grant); reconnect the mailbox."
      : `Google sign-in failed (${payload.error ?? `HTTP ${status}`})${description ? `: ${description}` : ""}`,
    code,
  );
}

async function tokenRequest(
  body: Record<string, string>,
  deps: GoogleDeps,
): Promise<TokenResponse> {
  let response: Response;
  try {
    response = await fetchImpl(deps)(GOOGLE_TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(body).toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new GoogleAuthError(
      `Google token endpoint unreachable: ${sanitizeHeaderValue(
        error instanceof Error ? error.message : String(error),
      )}`,
      "network",
    );
  }
  const payload = await readJson(response);
  if (!response.ok || !payload.access_token) throw tokenError(payload, response.status);
  return payload;
}

/** Exchange the consent code once; the caller persists the refresh token. */
export async function exchangeGoogleCode(
  input: { clientId: string; clientSecret: string; code: string; redirectUri: string },
  deps: GoogleDeps = {},
): Promise<{ accessToken: string; refreshToken?: string; expiresAt: number }> {
  const payload = await tokenRequest(
    {
      code: input.code,
      client_id: input.clientId,
      client_secret: input.clientSecret,
      redirect_uri: input.redirectUri,
      grant_type: "authorization_code",
    },
    deps,
  );
  return {
    accessToken: payload.access_token!,
    ...(payload.refresh_token ? { refreshToken: payload.refresh_token } : {}),
    expiresAt: now(deps) + (payload.expires_in ?? 3_600) * 1_000,
  };
}

/** The mailbox behind an access token, shown in the dashboard. */
export async function fetchGoogleAccount(
  accessToken: string,
  deps: GoogleDeps = {},
): Promise<{ email: string; verified: boolean } | null> {
  let response: Response;
  try {
    response = await fetchImpl(deps)(GOOGLE_USERINFO_ENDPOINT, {
      headers: { authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    return null;
  }
  if (!response.ok) return null;
  const payload = (await response.json().catch(() => ({}))) as {
    email?: unknown;
    email_verified?: unknown;
  };
  if (typeof payload.email !== "string" || !payload.email.trim()) return null;
  return {
    email: sanitizeHeaderValue(payload.email).toLowerCase(),
    verified: payload.email_verified === true,
  };
}

/**
 * Access tokens last about an hour. They are cached in memory only, keyed by a
 * digest so the refresh token itself is never used as a map key.
 */
const tokenCache = new Map<string, { accessToken: string; expiresAt: number }>();

function cacheKey(clientId: string, refreshToken: string): string {
  return crypto
    .createHash("sha256")
    .update(`${clientId}\u0000${refreshToken}`)
    .digest("hex");
}

export function resetGmailTokenCache(): void {
  tokenCache.clear();
}

async function gmailAccessToken(
  input: { clientId: string; clientSecret: string; refreshToken: string },
  deps: GoogleDeps,
): Promise<string> {
  const key = cacheKey(input.clientId, input.refreshToken);
  const cached = tokenCache.get(key);
  if (cached && cached.expiresAt - TOKEN_SAFETY_MS > now(deps)) {
    return cached.accessToken;
  }
  const payload = await tokenRequest(
    {
      client_id: input.clientId,
      client_secret: input.clientSecret,
      refresh_token: input.refreshToken,
      grant_type: "refresh_token",
    },
    deps,
  );
  tokenCache.set(key, {
    accessToken: payload.access_token!,
    expiresAt: now(deps) + (payload.expires_in ?? 3_600) * 1_000,
  });
  return payload.access_token!;
}

/**
 * Send through `users/me/messages/send`. A 401 retries once with a fresh
 * access token: Google can revoke a cached token before it expires.
 */
export async function sendGmailMessage(
  input: {
    clientId: string;
    clientSecret: string;
    refreshToken: string;
    message: EmailMessage;
  },
  deps: GoogleDeps = {},
): Promise<EmailTransportResult> {
  const raw = encodeGmailRaw(buildMimeMessage(input.message));
  const attempt = async (): Promise<Response> => {
    const accessToken = await gmailAccessToken(input, deps);
    try {
      return await fetchImpl(deps)(GMAIL_SEND_ENDPOINT, {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ raw }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      throw new GoogleAuthError(
        `Gmail API unreachable: ${sanitizeHeaderValue(
          error instanceof Error ? error.message : String(error),
        )}`,
        "network",
      );
    }
  };

  let response = await attempt();
  if (response.status === 401) {
    tokenCache.delete(cacheKey(input.clientId, input.refreshToken));
    response = await attempt();
  }
  const payload = (await response.json().catch(() => ({}))) as {
    id?: unknown;
    error?: { message?: unknown; status?: unknown };
  };
  if (!response.ok) {
    const message =
      typeof payload.error?.message === "string"
        ? sanitizeHeaderValue(payload.error.message)
        : `HTTP ${response.status}`;
    throw new GoogleAuthError(`Gmail API refused the message: ${message}`, "http");
  }
  return {
    messageId: typeof payload.id === "string" ? payload.id : undefined,
  };
}
