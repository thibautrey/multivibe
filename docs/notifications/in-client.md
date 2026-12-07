# In-client notifications

Account events (low balance, credit added, spend limit) already reach members by
email. This page covers the second channel: a stream any connected client can
read, independent of the inference protocol, plus the OpenCode terminal plugin
that displays it.

A provider cannot deliver an out-of-band message through a chat completion
without polluting the conversation, and an OpenAI-compatible client has no
schema for one. The notification stream therefore has its own shape and its own
endpoint.

## Stream

Both routes accept the same API key as inference, as `Authorization: Bearer
<key>` or `x-api-key`. The channel is the member behind the key; an
administrator or environment key reads the shared `pool` channel.

| Route | Shape |
| --- | --- |
| `GET /v1/notifications` | `{ "object": "list", "data": [...] }`, newest first |
| `GET /v1/notifications/stream` | `text/event-stream` with `snapshot` and `notification` events |

```jsonc
{
  "id": "6f1c…",
  "type": "balance.low",
  "severity": "warning",
  "title": "Low balance",
  "message": "Only $1.50 left before requests stop.",
  "createdAt": 1796640000000,
  "expiresAt": 1797244800000
}
```

`severity` is `info`, `success`, `warning` or `error`. `expiresAt` is optional;
an expired notification is neither returned nor delivered again. `data` is
reserved for future structured fields and never carries credentials.

The stream sends:

- an initial `snapshot` event with the current history, so a reconnecting client
  is consistent without persisting a cursor;
- one `notification` event per new entry, with the entry id as the SSE `id`;
- a comment heartbeat every 25 seconds, so proxies keep the connection open.

Each stream ends after 30 minutes and the client reconnects, so a revoked key
stops receiving without waiting for a restart. A channel may hold eight streams
at once (a ninth gets `429`); the OpenCode plugin opens exactly one. The
notification rings are bounded (50 entries per channel) and channels that have
been silent for 30 days are swept.

Notifications are held in a bounded in-process ring (50 entries per channel).
They are hints, not a durable ledger: after a control-plane restart the history
is empty, while the facts behind it (balance, quota, subscription) stay readable
through the [quota and subscription surface](../providers/quota-surface.md).

## Producers

The in-app channel mirrors the account events that already trigger email
(`balance_low`, `credit_added`, `topup_succeeded`, `spend_limit_reached`) in
`src/notifications/in-app.ts`. Publishing happens before email delivery, so a
member who never configured a mailbox still sees the warning in a connected
client. An email retry republishes the same intent, so an identical entry inside
a two-minute window is collapsed instead of stacking.

The low-balance notifier is installed unconditionally for this reason;
`MULTIVIBE_LOW_BALANCE_ALERTS` now only gates the email, not the in-app entry.

Service announcements use a shared `broadcast` channel. They are stored once and
merged into every member's view, so maintenance windows, new models or renewal
campaigns do not fan out per account. An administrator publishes one:

```sh
curl -X POST https://app.example.com/admin/notifications/announce \
  -H 'cookie: multivibe_admin_session=<session>' \
  -H 'content-type: application/json' \
  -d '{"title":"Scheduled maintenance","message":"Inference pauses tonight at 23:00 for 10 minutes.","severity":"warning","ttlSeconds":3600}'
```

`severity` is validated and defaults to `info`; `ttlSeconds` is capped at 30
days. The route is admin-only and returns the published notification.

## OpenCode plugin

`plugins/opencode-multivibe/` is the TUI part of an OpenCode plugin. It reads the
provider notification stream and shows a toast; warnings and errors also ask for
a system notification and sound when the terminal is not focused.

The plugin resolves its credentials in this order:

1. plugin options `apiKey` and `baseUrl`;
2. `MULTIVIBE_API_KEY` and `MULTIVIBE_BASE_URL`;
3. `~/.config/multivibe/opencode.json`, written by the auth command of the
   [OpenCode provisioning flow](../providers/opencode-provisioning.md).

Options in `cli.json` (a TUI-only package is not loaded from `opencode.json`):

```json
{
  "plugins": [
    { "package": "@multivibe/opencode", "options": { "baseUrl": "https://app.example.com" } }
  ]
}
```

For local development, point the entry at the directory instead of the published
package:

```json
{ "plugins": ["/absolute/path/to/plugins/opencode-multivibe"] }
```

The plugin keeps a bounded set of seen ids. A reconnect replays the snapshot but
never repeats a toast the member already saw. A dropped stream retries with a
bounded exponential backoff while the plugin is loaded.

## Tests

```sh
npm --prefix plugins/opencode-multivibe test
npx tsx --test src/notifications/center.test.ts src/notifications/stream-routes.test.ts
```

Covered: per-channel isolation, expiry, subscription lifecycle, event-to-copy
mapping, broadcast fan-out, key authentication, the SSE snapshot/live sequence
and its bounded lifetime, incremental frame parsing, reconnect without duplicate
toasts, and credential precedence.
