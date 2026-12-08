# Codex quota compatibility

Codex reads provider accounting from three places: a WHAM-style usage document,
a per-provider spend endpoint configured through `usage_url`, and a family of
`x-codex-*` headers on model responses. MultiVibe serves all three from the one
snapshot described in [quota-surface.md](quota-surface.md). The adapters rename
fields; they never recompute billing, query a provider or keep their own state.

This page pins the upstream contract these shapes were built against. A client
update can move that contract again, so treat the commit references below as
part of the specification, not as trivia.

## Upstream contract

| What | Where |
| --- | --- |
| `usage_url` provider field, monthly spend read | `openai/codex` commit `badc482b81`, pull request #65168, "Add monthly spend reads for custom model providers" (2026-12-02) |
| Projection into app-server account rate limits | `openai/codex` merge commit `986dc881be1b9c87e23ef45ffdc1fb2c33b2c285`, pull request #65193, "Expose gateway spend in app-server account rate limits" (2026-12-02) |
| Response deserializer | `codex-rs/codex-api/src/endpoint/usage.rs` |
| Header parser | `codex-rs/codex-api/src/rate_limits.rs` |
| App-server mapping | `codex-rs/app-server/src/request_processors/account_processor/usage.rs` |

## Provider spend: `GET /v1/usage/me`

A Codex custom provider can name this route as its `usage_url`:

```toml
[model_providers.multivibe]
name = "MultiVibe"
base_url = "https://multivibe.example.com/v1"
usage_url = "https://multivibe.example.com/v1/usage/me"
env_key = "MULTIVIBE_API_KEY"
wire_api = "responses"
```

Codex validates that URL itself: it must be HTTPS, it must belong to a custom
provider with its own credentials (`env_key`, a command-backed `auth` or a
gateway token), and redirects are rejected. MultiVibe therefore answers this
route directly and never with a `30x`.

The body is a monthly spend document, not the normalized MultiVibe snapshot:

```json
{
  "reached": false,
  "usage_periods": [
    {
      "period": "month",
      "period_start": 1793491200,
      "period_end": 1796083200,
      "current_usage_amount": { "amount": "12.345679", "unit": "usd" },
      "effective_usage_limit": { "amount": "20.000000", "unit": "usd" }
    }
  ]
}
```

The deserializer is strict, and each rule below is load-bearing:

- `usage_periods` holds exactly one period; a second entry fails to decode.
- `period` must be `"month"`; it is the only accepted variant.
- `period_end` must be strictly after `period_start`.
- Every amount is a decimal **string** with two to nine fraction digits. `"12"`
  and `"24.8"` are rejected; MultiVibe always writes six digits.
- `unit` must be `"usd"`.
- `effective_usage_limit` must be present. Only an explicit `null` means
  "no monthly cap"; omitting the key is a protocol error.
- `reached` is the spend-control flag the client renders as a reached cap.

Codex then derives the rest: `limit` becomes `"unlimited"` for a null cap,
`remaining_percent` is `100` minus the used share rounded ties-to-even (and
`100` when uncapped), and `resets_at` is `period_end`. Both rolling windows stay
empty for a `usage_url` provider, so these clients show the monthly figure only.

### What MultiVibe maps

| Codex field | Source |
| --- | --- |
| `period_start` | `period.startsAt`, or the start of the current UTC month |
| `period_end` | `period.resetsAt`, or the start of the next UTC month |
| `current_usage_amount` | `quota.credit.usedUsd` (or the tightest monthly window's used amount) |
| `effective_usage_limit` | `quota.credit.limitUsd` of the binding monthly cap, else `null` |
| `reached` | a month-scoped window's cap is spent |

Two deliberate omissions:

- The prepaid wallet is **not** a monthly cap. It is spendable credit, and
  presenting it as a subscription ceiling would misstate the plan. It still keeps
  the member serving after the cap is spent, which is why `reached` can be true
  while the member is not blocked.
- A daily or lifetime allowance is not converted into a monthly one. For such a
  member this route answers `404` with `code: "usage_unavailable"` instead of a
  shaped body, because the contract has no way to say "daily" or "lifetime" and
  a fabricated monthly ceiling would be worse than an absent report. Codex shows
  its usage read as failed and falls back to nothing, which is accurate.

```json
{
  "error": {
    "message": "This allowance is not monthly, so no Codex spend report exists.",
    "type": "invalid_request_error",
    "code": "usage_unavailable"
  }
}
```

## WHAM usage and its aliases

Codex builds read the same usage document from different paths depending on the
backend base URL they were built with. All of them serve one body:

```text
GET /backend-api/wham/usage
GET /backend-api/codex/usage
GET /api/codex/usage
GET /wham/usage
GET /codex/usage
```

These are separate routes, not redirects. The shape is documented in
[quota-surface.md](quota-surface.md); `plan_type`, `rate_limit.allowed`,
`rate_limit.limit_reached`, the two windows and `credits` all come from the same
snapshot as the headers below.

The `/backend-api/codex/usage` route exists on the public listener only. The TLS
backend relay keeps forwarding every `/backend-api/*` path untouched, so its
pass-through behavior is unchanged.

## Inference headers

Every successful inference response from the edge carries the family Codex
parses (`codex-rs/codex-api/src/rate_limits.rs`):

```http
x-codex-primary-used-percent: 18
x-codex-primary-window-minutes: 300
x-codex-primary-reset-at: 1796749200

x-codex-secondary-used-percent: 36
x-codex-secondary-window-minutes: 10080
x-codex-secondary-reset-at: 1797001200

x-codex-credits-has-credits: true
x-codex-credits-unlimited: false
x-codex-credits-balance: 24.80
```

- The primary window is the short one, normally five hours; the secondary window
  is the long one, normally seven days. Lengths come from the provider's
  `windowSeconds` when reported and fall back to those two canonical durations.
- Percentages are the used share, clamped to 0-100, written with two decimals.
  They are computed with the same rules as the WHAM body: the binding provider
  window per family, with the plan windows as fallback in the control plane.
- A window nobody reported is omitted. Codex already discards an all-zero
  window, and a synthesized reset date would be a lie. The edge reads provider
  usage snapshots, so a member whose windows are enforced only by plan windows
  and have no provider snapshot yet gets no headers for them; the WHAM document,
  rendered by the control plane, still reports those windows.
- The three credits headers are always written together: the parser ignores the
  block unless both booleans are present.
- Headers are set before the SSE body starts, so a streaming response carries the
  snapshot from the moment the stream opened. They cannot be updated mid-stream,
  and the next request reads the refreshed snapshot instead.

The edge owns runtime emission because it terminates inference. The control
plane exports `renderCodexQuotaHeaders` as the reference projection with the same
rules, covered by unit tests and used by any future Node inference path.

### Upstream headers are stripped

The transport copies provider response headers verbatim. Before inserting the
MultiVibe values, the edge removes every `x-codex-*` header the provider sent,
matched case-insensitively. This matters on shared accounts: an upstream account
answers with its own quota family, and forwarding it would show one member
another account's limits. The `x-multivibe-*` family is sanitized the same way.

The TLS backend relay is out of scope: it deliberately forwards `/backend-api/*`
untouched and never injects the member-scoped family.

`x-ratelimit-*` headers are neither emitted nor synthesized: MultiVibe does not
impose a per-key request budget.

## Discovery

`GET /.well-known/llm-provider.json` advertises the Codex shapes so an agent can
configure a client without guessing:

```json
{
  "endpoints": {
    "codex": {
      "usage": "/backend-api/wham/usage",
      "providerUsage": "/v1/usage/me",
      "usageAliases": [
        "/backend-api/codex/usage",
        "/api/codex/usage",
        "/wham/usage",
        "/codex/usage"
      ]
    }
  },
  "capabilities": {
    "codexQuotaHeaders": true,
    "codexProviderUsage": true,
    "chatgptConversationInit": false
  }
}
```

This document is a MultiVibe convention. It is not part of any OpenAI standard,
and every capability it lists is one the deployment actually serves.

## Limits

- The ChatGPT Desktop conversational backend (`POST /backend-api/conversation/init`,
  `GET /backend-api/models`, `GET /api/auth/session` and similar) is out of scope.
  Those routes carry identity, session and client-capability responsibilities
  well beyond quota reporting, and no structure may be inferred from their names.
  `chatgptConversationInit` stays `false`.
- One bucket is reported. Codex supports per-limit families
  (`x-<limit-id>-primary-used-percent`) and `additional_rate_limits`, but
  MultiVibe has a single enforced quota, so it never claims more.
- A `usage_url` provider is never treated as a real OpenAI subscription.
  `plan_type` is a compatibility label chosen from the member's plan name, not an
  entitlement claim.
- Querying the usage routes stays possible after the allowance is spent: the edge
  exempts them from its `429`, so a blocked member can still read why.
- A pool key has no member plan, so its spend report sums the usable accounts'
  provider balances against no cap. That is the existing pool semantics, not a
  member quota.

## Diagnostics

```sh
curl -i "$MULTIVIBE_URL/v1/usage/me" \
  -H "Authorization: Bearer $MULTIVIBE_API_KEY"
```

```sh
curl -i "$MULTIVIBE_URL/backend-api/wham/usage" \
  -H "Authorization: Bearer $MULTIVIBE_API_KEY"
```

```sh
curl -i "$MULTIVIBE_URL/backend-api/codex/usage" \
  -H "Authorization: Bearer $MULTIVIBE_API_KEY"
```

To inspect the headers on a model response, send one tiny request and read the
response headers:

```sh
curl -i "$MULTIVIBE_URL/v1/responses" \
  -H "Authorization: Bearer $MULTIVIBE_API_KEY" \
  -H "content-type: application/json" \
  -d '{"model":"gpt-5.1-codex-mini","input":"Say OK.","store":false}'
```

## Validation

```sh
node --import tsx --test src/quota-surface.test.ts src/quota-surface-routes.test.ts
CARGO_TARGET_DIR=/tmp/multivibe-quota-cargo cargo test -p multivibe-v1-edge quota_surface --lib
CARGO_TARGET_DIR=/tmp/multivibe-quota-cargo cargo test -p multivibe-v1-edge headers --lib
```

The TypeScript tests pin the document rules above: one monthly period, decimal
strings, an explicit null cap, a spent cap next to a covering wallet, and a
non-monthly allowance returning nothing. The Rust tests pin the alias routes, the
`429` exemption, the header values and the removal of upstream `x-codex-*`
headers. Feeding a response to a real Codex build is a separate, manual check and
is not part of this repository's test suite.
