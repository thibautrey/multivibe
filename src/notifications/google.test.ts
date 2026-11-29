import assert from "node:assert/strict";
import test from "node:test";
import {
  buildMimeMessage,
  encodeGmailRaw,
  formatAddress,
  googleAuthUrl,
  resetGmailTokenCache,
  sendGmailMessage,
} from "./google.js";
import type { EmailMessage } from "./types.js";

const MESSAGE: EmailMessage = {
  to: "sam@example.test",
  from: "MultiVibe <no-reply@example.test>",
  replyTo: "support@example.test",
  subject: "Top-up confirmed",
  text: "Hi Sam, $20.00 was added.\r\nSee you soon.",
  html: "<p>Hi Sam, <strong>$20.00</strong> was added.</p>",
};

function decodes(value: string): string {
  return Buffer.from(value, "base64").toString("utf8");
}

test("the MIME message is a multipart alternative with both bodies encoded", () => {
  const mime = buildMimeMessage(MESSAGE);
  assert.match(mime, /^From: MultiVibe <no-reply@example\.test>\r\n/);
  assert.match(mime, /\r\nTo: sam@example\.test\r\n/);
  assert.match(mime, /\r\nSubject: Top-up confirmed\r\n/);
  assert.match(mime, /\r\nReply-To: support@example\.test\r\n/);
  assert.match(mime, /multipart\/alternative; boundary="multivibe-[a-f0-9]+"/);

  const boundary = mime.match(/boundary="([^"]+)"/)![1];
  const textPart = mime.split(`--${boundary}`)[1];
  const htmlPart = mime.split(`--${boundary}`)[2];
  const textBody = textPart.split("\r\n\r\n")[1].trim();
  const htmlBody = htmlPart.split("\r\n\r\n")[1].trim();
  assert.equal(decodes(textBody), MESSAGE.text);
  assert.equal(decodes(htmlBody), MESSAGE.html);
  assert.ok(mime.endsWith(`--${boundary}--\r\n`));
});

test("headers cannot be forged through the subject, sender or recipient", () => {
  const mime = buildMimeMessage({
    ...MESSAGE,
    to: "sam@example.test\r\nBcc: thief@example.test",
    from: "MultiVibe\r\nBcc: thief@example.test <no-reply@example.test>",
    subject: "Hello\r\nBcc: thief@example.test",
  });
  // CRLF is collapsed, so the injected text stays inside the original value
  // and can never start a new header line.
  assert.equal(mime.split("\r\n").filter((line) => /^Bcc:/i.test(line)).length, 0);
  assert.equal(mime.split("\r\n").filter((line) => /^Subject:/.test(line)).length, 1);
});

test("extra headers are sanitized and cannot shadow the message headers", () => {
  const mime = buildMimeMessage({
    ...MESSAGE,
    headers: {
      "List-Unsubscribe": "<https://dash.example.test/unsubscribe/weekly?token=abc>",
      "Subject": "forged",
      "Bad Header": "ignored",
      "X-Trace": "ok\r\nBcc: thief@example.test",
    },
  });
  assert.match(
    mime,
    /\r\nList-Unsubscribe: <https:\/\/dash\.example\.test\/unsubscribe\/weekly\?token=abc>\r\n/,
  );
  assert.equal(mime.split("\r\n").filter((line) => /^Subject:/.test(line)).length, 1);
  assert.equal(mime.split("\r\n").filter((line) => /^Bcc:/i.test(line)).length, 0);
  assert.ok(!mime.includes("Bad Header:"));
  assert.ok(!mime.includes("forged"));
});

test("a non-ASCII subject is RFC 2047 encoded and a display name quoted", () => {
  const mime = buildMimeMessage({
    ...MESSAGE,
    subject: "Recharge confirmée",
    from: "MultiVibe Facturation <billing@example.test>",
  });
  const subject = mime.match(/Subject: =\?UTF-8\?B\?([^?]+)\?=/);
  assert.ok(subject, "subject must be encoded");
  assert.equal(Buffer.from(subject![1], "base64").toString("utf8"), "Recharge confirmée");
  assert.match(mime, /From: "MultiVibe Facturation" <billing@example\.test>/);
  assert.equal(formatAddress("plain@example.test"), "plain@example.test");
});

test("the Gmail raw field is base64url of the exact message", () => {
  const raw = encodeGmailRaw("From: a@example.test\r\n\r\nbody");
  assert.equal(raw.includes("+"), false);
  assert.equal(raw.includes("/"), false);
  assert.equal(Buffer.from(raw, "base64url").toString("utf8"), "From: a@example.test\r\n\r\nbody");
});

test("the consent URL requests offline Gmail send access with a single-use state", () => {
  const url = new URL(
    googleAuthUrl({
      clientId: "client.apps.googleusercontent.com",
      redirectUri: "https://dash.example.test/admin/notifications/google/callback",
      state: "state-123",
      loginHint: "alerts@example.test",
    }),
  );
  assert.equal(url.origin + url.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
  assert.equal(url.searchParams.get("client_id"), "client.apps.googleusercontent.com");
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("access_type"), "offline");
  assert.equal(url.searchParams.get("prompt"), "consent");
  assert.equal(url.searchParams.get("state"), "state-123");
  assert.equal(url.searchParams.get("login_hint"), "alerts@example.test");
  assert.match(url.searchParams.get("scope")!, /gmail\.send/);
  assert.match(url.searchParams.get("scope")!, /openid/);
});

type Call = { url: string; init?: RequestInit };

function fakeGoogle(
  options: {
    tokenStatus?: number;
    tokenBody?: unknown;
    sendStatuses?: number[];
    sendBody?: unknown;
  } = {},
) {
  const calls: Call[] = [];
  const sendStatuses = [...(options.sendStatuses ?? [200])];
  const fetchImpl = async (input: string, init?: RequestInit) => {
    calls.push({ url: input, init });
    if (input === "https://oauth2.googleapis.com/token") {
      return new Response(
        JSON.stringify(
          options.tokenBody ?? {
            access_token: "access-1",
            refresh_token: "refresh-1",
            expires_in: 3600,
          },
        ),
        { status: options.tokenStatus ?? 200, headers: { "content-type": "application/json" } },
      );
    }
    const status = sendStatuses.shift() ?? 200;
    return new Response(JSON.stringify(options.sendBody ?? { id: "gmail-message-1" }), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
  return { calls, fetchImpl };
}

test("sending refreshes once, then posts the raw message to the Gmail API", async () => {
  resetGmailTokenCache();
  const google = fakeGoogle();
  const input = {
    clientId: "client-id",
    clientSecret: "client-secret",
    refreshToken: "refresh-token",
    message: MESSAGE,
  };
  const first = await sendGmailMessage(input, { fetchImpl: google.fetchImpl });
  const second = await sendGmailMessage(input, { fetchImpl: google.fetchImpl });

  assert.deepEqual(first, { messageId: "gmail-message-1" });
  assert.deepEqual(second, { messageId: "gmail-message-1" });
  assert.equal(
    google.calls.filter((call) => call.url === "https://oauth2.googleapis.com/token").length,
    1,
    "the access token is cached between sends",
  );
  const send = google.calls.find((call) => call.url.includes("/messages/send"))!;
  assert.equal(
    (send.init!.headers as Record<string, string>).authorization,
    "Bearer access-1",
  );
  const body = JSON.parse(String(send.init!.body)) as { raw: string };
  assert.match(Buffer.from(body.raw, "base64url").toString("utf8"), /^From: MultiVibe/);
});

test("a revoked access token retries once with a fresh refresh", async () => {
  resetGmailTokenCache();
  const google = fakeGoogle({ sendStatuses: [401, 200] });
  const result = await sendGmailMessage(
    {
      clientId: "client-id",
      clientSecret: "client-secret",
      refreshToken: "refresh-token",
      message: MESSAGE,
    },
    { fetchImpl: google.fetchImpl },
  );
  assert.deepEqual(result, { messageId: "gmail-message-1" });
  assert.equal(
    google.calls.filter((call) => call.url.includes("/messages/send")).length,
    2,
  );
  assert.equal(
    google.calls.filter((call) => call.url === "https://oauth2.googleapis.com/token").length,
    2,
  );
});

test("an invalid_grant surfaces an actionable error without echoing secrets", async () => {
  resetGmailTokenCache();
  const google = fakeGoogle({
    tokenStatus: 400,
    tokenBody: { error: "invalid_grant", error_description: "Token has been expired or revoked." },
  });
  await assert.rejects(
    sendGmailMessage(
      {
        clientId: "client-id",
        clientSecret: "super-secret-value",
        refreshToken: "refresh-token-value",
        message: MESSAGE,
      },
      { fetchImpl: google.fetchImpl },
    ),
    (error: Error) => {
      assert.match(error.message, /reconnect the mailbox/);
      assert.equal(error.message.includes("super-secret-value"), false);
      assert.equal(error.message.includes("refresh-token-value"), false);
      return true;
    },
  );
});

test("a Gmail API rejection reports the provider message only", async () => {
  resetGmailTokenCache();
  const google = fakeGoogle({
    sendBody: { error: { status: "PERMISSION_DENIED", message: "Delegation denied" } },
    sendStatuses: [403],
  });
  await assert.rejects(
    sendGmailMessage(
      {
        clientId: "client-id",
        clientSecret: "client-secret",
        refreshToken: "refresh-token",
        message: MESSAGE,
      },
      { fetchImpl: google.fetchImpl },
    ),
    /Gmail API refused the message: Delegation denied/,
  );
});
