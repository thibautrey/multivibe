# Email notifications

MultiVibe can send transactional account emails (low balance, successful
top-up, administrator credit, spend limit) over SMTP or through a connected
Google Workspace / Gmail mailbox. Once a mailbox is configured it can also send
the opt-out onboarding tips, usage recaps, annual review and monthly subscription
offers. The feature is opt-in and safe to call from
billing code: a disabled or incomplete configuration returns a `skipped` result
instead of throwing.

Two delivery providers exist:

- **SMTP**, configured only through environment variables (below).
- **Google Workspace / Gmail**, connected from the dashboard with OAuth. The
  admin supplies a Google OAuth client id and secret in **Email delivery**, then
  approves the send-only scope for the mailbox. The refresh token is stored in
  a `0600` file outside `accounts.json`.

The implementation lives in `src/notifications/`:

| File | Purpose |
| --- | --- |
| `config.ts` | `SmtpConfig`, `smtpConfigFromEnv()`, completeness check |
| `transport.ts` | nodemailer SMTP transport (injectable behind `EmailTransport`) |
| `templates.ts` | shared dark-friendly HTML layout, plain-text alternative, escaping |
| `service.ts` | `NotificationService`, `notifyUserEvent()`, `sendNotification()` |
| `settings.ts` | effective configuration: dashboard credentials first, environment second |
| `credentials.ts` | `0600` settings file, masking, normalization |
| `google.ts` | Google OAuth + Gmail API transport (raw RFC 822, token cache) |
| `types.ts` | typed events, transport boundary, results |

## Configuration (SMTP)

All values are optional unless noted. A stock instance keeps email disabled.
These variables configure the SMTP provider only; the dashboard section below
covers the Google Workspace provider.

| Variable | Default | Meaning |
| --- | --- | --- |
| `MULTIVIBE_SMTP_ENABLED` | `false` | Set to exactly `true` to enable delivery. |
| `SMTP_HOST` | — | Relay hostname. Required when enabled. |
| `SMTP_PORT` | `587` | Relay port, capped to `1..65535`. |
| `SMTP_SECURE` | `false` | `true`: implicit TLS (usually port 465). `false`: STARTTLS is required. |
| `SMTP_USER` | — | Optional SMTP AUTH username. |
| `SMTP_PASSWORD` | — | Optional SMTP AUTH password. Set with `SMTP_USER`, or leave both empty. |
| `SMTP_FROM` | `MultiVibe <no-reply@multivibe.cloud>` | Envelope `From` header. |
| `SMTP_REPLY_TO` | — | Optional `Reply-To` header. |
| `MULTIVIBE_CLOUD_API_BASE_URL` | `https://app.multivibe.cloud` | Base URL for CTA links (`/billing`). |

See `.env.example` for a copy-paste block. Docker deployments should pass the
same values through `docker-compose.yml` (already wired) or an `.env` file next
to it.

Configuration rules:

- `MULTIVIBE_SMTP_ENABLED` must be `true`; any other value disables SMTP
  delivery. A connected mailbox in the dashboard can still enable email.
- `SMTP_HOST` and a non-empty `SMTP_FROM` are required.
- `SMTP_USER` and `SMTP_PASSWORD` must be set together. A half-set pair is
  treated as **incomplete**, never as anonymous delivery.
- When disabled or incomplete, `notifyUserEvent()` / `sendNotification()`
  return `{ status: "skipped", reason: "disabled" | "incomplete_config" }`
  without touching the account store or the network.

## Google Workspace / Gmail (dashboard)

Open **Email delivery** in the dashboard as an administrator (`?tab=email`).
The panel has three sections: delivery status, sender settings, and the Google
mailbox connection.

1. Create a Google Cloud project and enable the
   [Gmail API](https://console.cloud.google.com/apis/library/gmail.googleapis.com).
2. Create an OAuth client of type **Web application** and register the
   **Authorized redirect URI** shown in the panel. The panel derives it from
   `MULTIVIBE_PUBLIC_URL` when set, otherwise from the request host. It must be
   the exact public HTTPS URL ending in
   `/admin/notifications/google/callback`.
3. Paste the client id and client secret, save, then **Connect Google mailbox**
   and approve the consent screen with the mailbox account.
4. Use **Send a test email** to verify delivery to your own account.

Only `https://www.googleapis.com/auth/gmail.send`, `openid` and `email` are
requested: MultiVibe can send mail and read the address, never the mailbox.
`access_type=offline` and `prompt=consent` force a refresh token, including on a
re-connection. Access tokens are cached in memory for their lifetime and
retried once on `401`; a revoked authorization surfaces
`invalid_grant` and the panel asks to reconnect.

### Stored settings

| Location | Contents | Permissions |
| --- | --- | --- |
| `NOTIFICATION_CREDENTIALS_PATH` (default: `notification-credentials.json` next to `accounts.json`) | provider, enable switch, sender, reply-to, Google client id/secret, refresh token, connected mailbox, last OAuth error, pending consent state | `0600` |

Rules:

- The API never returns the client secret or the refresh token. The dashboard
  only receives `hasClientSecret` / `hasRefreshToken` booleans, and the secret
  field is write-only: an empty value keeps the stored secret, `null` clears it.
- The file wins over the environment, so an admin can switch provider or turn
  delivery off without restarting the container. `MULTIVIBE_SMTP_ENABLED` and
  `SMTP_*` remain the configuration for the SMTP provider.
- **Disconnect** deletes the refresh token, keeps the OAuth client, switches the
  provider back to SMTP and lets the existing relay keep delivering.
- The Google callback (`GET /admin/notifications/google/callback`) is the only
  unauthenticated route. It is authenticated by the single-use `state` stored
  with the pending flow (15 minute TTL); a forged or expired state redirects to
  the dashboard with an error instead of exchanging a code.
- A corrupt or unreadable file never breaks billing hooks: the resolver falls
  back to the environment configuration.

### TLS

The transport never falls back to clear text:

- `SMTP_SECURE=true` opens implicit TLS immediately. Use it for port 465.
- `SMTP_SECURE=false` requires STARTTLS; a relay that does not advertise the
  upgrade fails instead of receiving credentials in the clear.
- TLS 1.2 is the minimum. Connection, greeting and socket timeouts are 10 s,
  10 s and 30 s.

Nodemailer protocol logging is disabled, so SMTP commands (credentials) and
`DATA` (message bodies) are never written to stdout.

## Events

Events are a discriminated union in `types.ts`. Every event has a stable
English subject, an HTML alternative and a plain-text alternative.

| Type | Payload | Subject |
| --- | --- | --- |
| `balance_low` | `{ remainingCreditUsd, thresholdUsd?, ctaUrl? }` | `Your MultiVibe credit is low` |
| `topup_succeeded` | `{ amountUsd, balanceUsd?, ctaUrl? }` | `Your MultiVibe top-up succeeded` |
| `credit_added` | `{ amountUsd, balanceUsd?, note?, ctaUrl? }` | `Credit added to your MultiVibe account` |
| `spend_limit_reached` | `{ limitUsd, spentUsd?, periodLabel?, ctaUrl? }` | `You reached your MultiVibe spend limit` |
| `test_email` | `{ ctaUrl? }` | `Your MultiVibe email notifications are working` |
| `onboarding_connect_provider` | `{ ctaUrl?, unsubscribeUrl? }` | `One place for all your AI accounts` |
| `onboarding_create_api_key` | `{ ctaUrl?, unsubscribeUrl? }` | `Create your first MultiVibe API key` |
| `onboarding_first_request` | `{ ctaUrl?, unsubscribeUrl? }` | `Make your first request through MultiVibe` |
| `onboarding_explore_features` | `{ ctaUrl?, unsubscribeUrl? }` | `Get more out of MultiVibe` |
| `weekly_digest` | `{ periodLabel, requests, successRate, activeDays, tokensInput, tokensOutput, tokensTotal, costUsd, avgLatencyMs, topModel?, topModelRequests?, busiestDay?, busiestDayRequests?, tokensRankWeek?, tokensRankMonth?, ctaUrl?, unsubscribeUrl? }` | `Your MultiVibe week in numbers` |
| `subscription_offer` | `{ periodLabel, windowDays, requests, tokensTotal, costUsd, planName, planPriceUsd, savingsUsd, ctaUrl?, unsubscribeUrl? }` | `Start your week saving {amount} on MultiVibe` |
| `yearly_recap` | `{ year, periodLabel, requests, successRate, activeDays, tokensInput, tokensOutput, tokensTotal, costUsd, avgLatencyMs, topModel?, topModelRequests?, modelsUsed?, busiestMonth?, busiestMonthRequests?, favoriteWeekday?, favoriteWeekdayRequests?, longestStreakDays?, tokensRank?, ctaUrl?, unsubscribeUrl? }` | `Your MultiVibe year in review` |
| `member_invite` | `{ inviteUrl, expiresAt?, instanceName? }` | `You're invited to MultiVibe` |
| `password_reset` | `{ resetUrl, expiresAt?, instanceName? }` | `Reset your MultiVibe password` |

Amounts are rendered in USD with `Intl.NumberFormat("en-US", { style:
"currency", currency: "USD" })`. `ctaUrl` is optional; only absolute `http:` or
`https:` URLs are accepted. Anything else falls back to
`<MULTIVIBE_CLOUD_API_BASE_URL>/billing`.

`credit_added` is emitted when an administrator grants an allowance or tops up
a member's prepaid balance from **Users → Credit**, and when the member's
scheduled free monthly auto-recharge is credited. The call is fire-and-forget
and its CTA opens the member's dashboard credit tab, using `MULTIVIBE_PUBLIC_URL`
when configured and the request origin otherwise. Debits and direct quota edits
send no credit email, but either can trip the low-balance alert described below
when it leaves the remaining credit at or below the member's threshold.

`member_invite` is sent when an administrator creates a user without a password
or presses **Invite** for an existing member. The account is created either way,
the response still carries the single-use link for manual sharing, and a failed
or disabled mailbox never turns the admin action into an error.

`password_reset` is sent when a member uses **Forgot password?** on the sign-in
form or when an administrator presses **Send password reset** in the Users tab.
The link is single-use and expires after one hour; accepting it replaces the
password and invalidates the member's other sessions without removing their
registered passkeys. A request for an unknown or suspended account sends nothing
and still answers successfully, so the public endpoint cannot be used to
enumerate accounts. The emailed link is built only from `MULTIVIBE_PUBLIC_URL`;
without it, the public request still succeeds but no email is sent, because a
request-derived link would either be unreachable behind the edge or controlled
by the caller.

### Onboarding journey

`src/onboarding/journey.ts` owns a small state machine for product-tip emails.
A background tick runs at startup and hourly; it never fires a one-off event,
so a missed tick is caught up on the next run. For every active member it reads:

| State | Source |
| --- | --- |
| Account age | `user.createdAt` |
| Own provider accounts | `Account.ownerId` |
| Own API keys | `StoredProxyApiKey.ownerId` |
| Requests | `user.usage.requests` |
| Opt-out | `user.onboardingEmails.optedOutAt` |

The declarative `ONBOARDING_STEPS` list gates each email by day and by state:

| Step | Day window | Sends when |
| --- | --- | --- |
| `connect_provider` | 3–21 | The member owns no provider account |
| `create_api_key` | 5–21 | The member owns no API key |
| `first_request` | 7–24 | No request has been recorded |
| `explore_features` | 14–30 | Requests have started flowing |

Every send is capped at one per member per run and separated by
`ONBOARDING_MIN_GAP_MS` (two days), so a late sequence catches up over days
instead of arriving as a burst. The step id is written to
`onboardingEmails.sent` only after the transport reports `sent`; a failed
delivery is retried on the next tick. Older accounts outside every window are
never onboarded, so upgrading an instance does not email the existing base.

Emails carry absolute links to the member's own instance: Providers with the
add dialog open (`?tab=accounts&setup=provider`), API keys, the quick start and
Activity. The CTA origin comes from `MULTIVIBE_PUBLIC_URL`; without it the
template falls back to `MULTIVIBE_CLOUD_API_BASE_URL`.

Delivery is opt-out. The journey stores a random `onboardingEmails.token` before
the send, and every email footer links to
`GET /unsubscribe/onboarding?token=…`. That GET only renders a confirmation
page; a link prefetcher cannot unsubscribe anyone. The `POST` behind its button,
or the **Send me product tips and onboarding guidance** preference on the
account's **Notifications** page, sets `optedOutAt` and
stops the journey. Transactional account emails are unaffected.

Disable the whole journey with `MULTIVIBE_ONBOARDING_EMAILS=false`.

### Weekly usage recap

`src/weekly-digest/digest.ts` sends one recap per week to members who used the
API. The send instant is **Sunday 18:00 in the server timezone** (set `TZ` on
the container to match the household); the covered window is the seven local
days ending at that instant.

A scheduler tick runs every 15 minutes. A recap stays shippable for 12 hours
after its Sunday 18:00 instant, so a short outage is caught up on the next
start, while enabling the feature or restarting later in the week never emails
a stale week. A member is emailed only when the report for the window contains
at least one request; every other member is counted and skipped.

| Number | Source |
| --- | --- |
| Requests, success rate, errors | Client traces in the analytics index |
| Input, output and total tokens | Provider attempts in the analytics index |
| Estimated cost, average response time | Billed provider attempts and client latency |
| Top model | Most used model among the window's attempts |
| Active days, busiest day | Hourly timeseries, grouped by local calendar day |

The window is queried through the exact user-scoped `stats` analytics report,
never through `user.usage`, whose counters cover a billing period rather than a
week. The numbers therefore include requests from before a subscription window
reset and exclude another member's traffic by construction.

The report excludes the cost of attempts served by a provider account the
member owns (`Account.ownerId`). Those requests still count as tokens, requests
and models, but the member pays that provider directly, so MultiVibe does not
bill them and the recap must not present them as prepaid consumption. The
member's activity dashboard keeps the full upstream value and can therefore
show a higher cost for the same window.

#### Gamified token ranks

The recap also shows where the member stands by total tokens generated, both for
the week and for the calendar month to date. The run queries the weekly report
for every recap candidate first, then the month-to-date report, and ranks each
cohort once; only the recipient's own position, the cohort size and the share
of members behind them reach the template.

- The week cohort is the members who generated tokens during the week; the month
  cohort is every member who generated tokens since the first of the month.
- Ranks are anonymous by construction: no other member's name, email, amount or
  identifier is available to the template, so a forwarded email exposes nothing.
- Members without tokens in the window are excluded, and a cohort smaller than
  three carries no rank at all, so a two-member instance never turns "1 of 2"
  into a statement about the only other person. A cohort where every member has
  the same token count carries no rank either.
- Ties share the best rank. The percentage is the share of the cohort strictly
  behind the recipient, so tied members are never counted as behind one another:
  rank 1 of 12 reads "ahead of 92% of members".
- The cohort is stable across a delivery retry: members already served on an
  earlier tick stay in the ranking even though they are not emailed again. A
  member whose analytics report fails on the retry tick drops out of that
  tick's cohort, which is the known limit of this guarantee.
- The monthly rank is optional: when its extra report is unavailable the recap
  still goes out with the weekly rank only, and the failure is logged.

Nothing else needs to be configured; the ranks are part of the recap.

Idempotency is per member and per week: `weeklyEmails.lastSentFor` stores the
send instant and is written only after the transport reports `sent`. A failed
delivery is retried by the next tick, while members already served are skipped
for delivery but still count in the token-ranking cohort when their report is
available, and a restart never re-sends the same week. The unsubscribe token is
written before the first send so the footer link works immediately.

Delivery is opt-out and separate from product tips. Every recap links to
`GET /unsubscribe/weekly?token=…`, which only renders a confirmation page; the
`POST` behind its button, or the **Send me weekly and yearly usage recaps**
preference on the account's **Notifications** page, sets
`weeklyEmails.optedOutAt` and stops both recaps. The message also
carries a `List-Unsubscribe` header so the mail client can offer its own
unsubscribe control. Transactional account emails are unaffected.

Disable the whole recap with `MULTIVIBE_WEEKLY_DIGEST=false`.

### Annual review

`src/yearly-recap/recap.ts` sends a longer "year in review" email on **December
24 at 10:00 in the server timezone**. It covers January 1 00:00 through that
send instant and stays shippable for 36 hours, so an outage on the 24th is
caught up on the next tick without emailing a stale review in January.

The email repeats the weekly tiles and adds year-specific numbers: the longest
streak of consecutive active days, the busiest month, the favorite weekday, the
number of distinct models explored, the top model, and the member's token rank
for the year. It uses the same anonymous ranking rules as the weekly recap and
the same analytics report, queried over the yearly window.

The annual review shares the weekly recap's preference, unsubscribe token and
footer link (`GET /unsubscribe/weekly?token=…`), so one switch governs both
messages. Idempotency is per member and per year:
`weeklyEmails.lastYearSentFor` stores the year and is written only after the
transport reports `sent`, so repeated ticks and restarts never send the same
year twice. Members with no request during the year receive nothing. The weekly
recap keeps its own schedule; on a week that contains December 24 a member can
therefore receive both messages.

Disable the annual review with `MULTIVIBE_YEARLY_RECAP=false`; the weekly recap
is controlled separately by `MULTIVIBE_WEEKLY_DIGEST`.

### Monthly subscription offers

`src/subscription-nudge/nudge.ts` sends a promotional offer to members who still
pay as they go, using the same analytics report as the usage recap. It is
inactive until an administrator publishes at least one enabled subscription
plan with a price in the dashboard; with no such plan the scheduler does nothing.

To avoid spamming anyone, a member receives **at most one offer per calendar
month**. The send instant is the **first Monday of the month at 09:00 in the
server timezone** and stays shippable for 12 hours, so an outage during the
morning catches up the same day while enabling the feature later in the month
waits for the next first Monday. The covered window is the 28 days ending at
that instant (four weeks, to compare against a monthly plan price); a member who
was already served cannot be served again in the same month.

A member receives the offer only when all of the following hold:

- role `member`, active account, valid email address;
- the member is not on a subscription plan (`plan.mode !== "subscription"`);
- usage is billed from a prepaid wallet (`walletUsd`) and no administrator
  allowance applies, so the recorded cost is prepaid credit the member spent;
- the member did not opt out of subscription offers;
- the analytics report shows a positive recorded cost in the window;
- an enabled plan with a price leaves a saving of at least one dollar.

Accounts covered by an administrator allowance, unlimited credit or a mix of an
allowance and a wallet receive nothing: their usage is free or only partly
billed, and the analytics report cannot attribute the granted part per request,
so the email would overstate the saving. A wallet can also hold administrator
adjustments or bonus credit, so the email describes recorded prepaid spend, not
a bank statement.

The run recommends the **cheapest qualifying plan** whose caps can carry the
member's observed usage. The plan's 5-hour and weekly spend, token and request
caps must each cover the member's peak usage in that window, each dimension
measured on its own worst window, derived from the hourly timeseries with a
rolling 5-hour and 7-day sum; when the report carries no timeseries, the whole
window's totals are used as a conservative stand-in.
A plan that only covers the 28-day average could still block the member during
their busiest week, so it is not recommended. The email states the four-week
spend, the plan's published monthly price and the difference, and carries a
footnote that the figure is an estimate, that plan usage limits may apply and
that plans are offered by the workspace administrator. Only the recipient's own
usage is placed in the message.

#### Off-peak timing

When the administrator has published an **off-peak calendar** (`offPeak`) and at
least one billed model rate carries an **off-peak rate**, the same offer also
compares two ways of getting the member's usage down:

- **Move some work off-peak.** `SUBSCRIPTION_NUDGE_OFF_PEAK_SHIFT_SHARE` (35%) of
  the member's on-peak usage is moved into the first off-peak window that starts
  after it, spread over at most twelve hours of that window, and repriced at the
  off-peak rates. A cheaper plan that covers this projected usage is offered
  only when its price is strictly below the plan the member's current habits
  already buy, and the message says which share of the work it assumes.
- **Run everything on-peak.** The recorded off-peak hours are repriced at the
  standard rate, so the plan sized on that scenario needs no timing discipline.
  It is shown as the alternative when it is a different (larger) plan.

The blended discount follows the member's own model mix: each model's recorded
spend weights the rate difference its billed entry declares, and a model without
an off-peak rate earns nothing. With no calendar, no off-peak rate or no hourly
timeseries the email is exactly the single-plan offer described above, because
moving work in time would then cost the same. The saving is always stated
against the recorded prepaid spend, never against the projection: shifting is
the condition for the lower price, not a saving the member already has. The
email also carries the off-peak window label and a footnote that the lower rate
only applies while the work actually runs inside that window.

Idempotency is per member and per month: `subscriptionOffers.lastSentFor` stores
the send instant and is written only after the transport reports `sent`, so a
failed delivery is retried on a later tick and a restart never re-sends a month
already recorded. A crash between the transport and that marker can duplicate
one message: delivery is at-least-once, not exactly-once. The unsubscribe token
is written before the first send so the footer link works immediately.

Delivery is opt-out and **separate from product tips and usage recaps**. Every
offer links to `GET /unsubscribe/subscription-offers?token=…`, which only
renders a confirmation page; the `POST` behind its button, or the **Send me
subscription offers and plan suggestions** preference on the account's
**Notifications** page, sets `subscriptionOffers.optedOutAt` and stops the
monthly offers. The message also carries a `List-Unsubscribe` header.
Transactional account emails are unaffected.

Promotional email is opt-in: enable the sender with
`MULTIVIBE_SUBSCRIPTION_NUDGE=true`.

### Low-balance alert

`balance_low` is sent automatically while member usage is recorded. Every
member has the alert **on at $5** by default; the amount and the on/off switch
live on the member's **Credit** tab (`/?tab=billing`) and are stored as
`user.lowBalanceEmails`. Nothing else needs to be configured: the alert follows
the mailbox settings above.

- Remaining credit is the figure the dashboard already shows: the period
  allowance plus the prepaid wallet, less the current spend.
- The email fires on the first balance movement that lands at or below the
  threshold, and is not repeated while the balance stays low.
- Climbing back above the threshold (top-up, allowance reset, administrator
  credit) re-arms it, so the next drop alerts again. Changing the threshold or
  re-enabling the alert re-evaluates the current balance right away.
- A transport failure releases the marker for that attempt, so the next balance
  movement retries instead of losing the warning for the whole low period. A
  disabled or incomplete mailbox skips the send without blocking accounting.
- Unlimited credit (no period allowance and no prepaid wallet) never alerts.
- The stored amount is rounded to cents; `0` means "alert only once the balance
  is actually empty".

Disable the whole sender with `MULTIVIBE_LOW_BALANCE_ALERTS=false`; member
preferences are kept and re-enabling resumes on the next low movement. While
the mailbox is disabled or incomplete the send is skipped, and the alert is
retried only after credit climbs back above the threshold and drops again. The
marker is written before the send, so a crash in that window can duplicate one
email: delivery is at-least-once, not exactly-once.

### Adding an event

1. Add a key and payload to `NotificationPayloads` in
   `src/notifications/types.ts`.
2. Add the matching template to `TEMPLATES` in
   `src/notifications/templates.ts` and a `case` in `buildTemplate()`.

The `switch` uses a `never` exhaustiveness check, so `npx tsc -b` fails until
the new event has a template.

## API

```ts
import type { AccountStore } from "./store.js";
import { notifyUserEvent, sendNotification } from "./notifications/index.js";

// Resolve the member by id, then send. This is the billing-hook entry point.
const result = await notifyUserEvent(store, userId, {
  type: "balance_low",
  data: { remainingCreditUsd: 2.4, thresholdUsd: 5 },
});

// Explicit recipient, when there is no user record.
const direct = await sendNotification({
  to: "member@example.com",
  type: "spend_limit_reached",
  data: { limitUsd: 50, spentUsd: 50, periodLabel: "November 2026" },
});
```

For dependency injection or a long-lived instance, construct the service once:

```ts
import { createNotificationService } from "./notifications/index.js";

// Reads the dashboard credentials file first, then the environment.
const notifications = createNotificationService();
await notifications.notifyUserEvent(store, userId, event);
await notifications.sendNotification(input, "Sam"); // optional greeting name
```

Results:

```ts
type NotificationResult =
  | { status: "sent"; type: NotificationEventType; to: string; messageId?: string }
  | { status: "skipped"; type: NotificationEventType; reason: "disabled" | "incomplete_config" | "user_not_found" | "missing_email" }
  | { status: "failed"; type: NotificationEventType; error: string };
```

Behavior details:

- A missing user returns `user_not_found`; an empty or invalid address returns
  `missing_email`. Neither creates a transport.
- **Suspended members still receive email.** Only a missing address is skipped.
- Transport errors return `failed` with a sanitized error and log one warning
  (`notifications: <type> email failed: ...`). The error is redacted for the
  SMTP username and password, or the Google client id, secret and refresh token.
- The service does not deduplicate events. A billing hook that may replay a
  webhook must keep its own idempotency guard (for example on `paymentId`)
  before calling it.
- Do not pass API keys, full payment ids, card data or other secrets in event
  payloads. The templates only need amounts, thresholds and labels.

### Future billing hook example

```ts
async function afterWalletCredit(store: AccountStore, userId: string, amountUsd: number) {
  const user = await store.findUser(userId);
  if (!user) return;
  await notifyUserEvent(store, userId, {
    type: "topup_succeeded",
    data: { amountUsd, balanceUsd: user.walletUsd },
  });
}
```

The call is safe inside a request or payment poller: it never throws for
configuration or delivery problems. Callers that need observability can inspect
the returned `status` and log it themselves.

## Delivery history

Every attempt is appended to `notification-deliveries.jsonl` next to the
credentials file; set `NOTIFICATION_DELIVERY_LOG_PATH` to move it. Each line
holds the recipient, the event type, the outcome (`sent`, `failed`, `skipped`),
the skip reason or sanitized error, the provider and the Message-ID. The
rendered subject and body are never written, and the file is `0600` like the
credentials file.

The dashboard's **Notifications → Sent emails** tab lists the newest attempts,
including the skips that explain why a member received nothing. The log is
bounded to 500 entries and 512 KiB: past that, the oldest lines are dropped.
An empty list only means no attempt was recorded since this version started.

## Security notes

- All interpolated values are HTML-escaped before entering the layout or an
  attribute; headers are collapsed to a single line.
- Extra message headers (today only `List-Unsubscribe`) are allow-listed by
  name and value, and can never shadow `From`, `To`, `Subject` or another header
  the MIME builder writes itself.
- CTA links allow only absolute `http:`/`https:` URLs.
- Emails contain no secrets, API keys, credentials or full payment
  identifiers. Payment ids are intentionally not part of any template.
- SMTP credentials exist only in process environment / deployment secrets and
  are never logged, persisted in `accounts.json`, or included in a message.
- Google credentials (client secret and refresh token) live in the `0600`
  settings file, are never returned by the API and are masked in error text.
- The transport boundary (`EmailTransport`) keeps unit tests off the network:
  `src/notifications/email.test.ts` uses a fake transport.

## Tests

```sh
npx tsc -b
npx tsx --test src/notifications/email.test.ts \
  src/notifications/google.test.ts \
  src/routes/admin/notifications.test.ts \
  src/weekly-digest/digest.test.ts \
  src/weekly-digest/unsubscribe.test.ts \
  src/subscription-nudge/nudge.test.ts \
  src/subscription-nudge/unsubscribe.test.ts \
  src/yearly-recap/recap.test.ts
```

The suites cover disabled and incomplete configuration, each event's subject
and escaped values, missing user/email skips, suspended members, USD formatting,
unsafe CTA fallback, credential redaction, and delivery failures. The Google
suites cover the MIME encoding and header-injection guard, the consent URL,
token refresh and caching, one retry on `401`, `invalid_grant` handling,
write-only secret storage, the `0600` file mode, forged/expired OAuth state,
provider switch and disconnect.
