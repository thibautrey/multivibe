# Client-facing quota and subscription surface

OpenCode does not discover subscription quotas for an arbitrary custom
provider: it accounts tokens and cost, but a provider only shows remaining
subscription windows when a client knows that provider's private endpoint.
MultiVibe already refreshes those windows, wallet balances and per-member
plans. This page describes the compatibility surface that exposes the same
snapshot to clients without patching OpenCode.

One normalized snapshot is rendered into several shapes. Adapters rename
fields; they never recompute billing.

## Authentication and scope

Every route except `/.well-known/llm-provider.json` requires a MultiVibe proxy
API key, sent as `Authorization: Bearer <key>` or `x-api-key: <key>`.

- An environment key (`PROXY_API_KEY`, `PROXY_API_KEYS`) or a dashboard key
  without an owner reads the shared pool.
- A dashboard key owned by a member is scoped to that member's plan, wallet and
  the accounts the member may use. Accounts owned by another member are never
  included.
- `ADMIN_TOKEN` reads the shared pool and is intended for diagnostics.

Responses are `Cache-Control: no-store`. An unknown or missing key returns
`401` with `WWW-Authenticate: Bearer`.

## Endpoints

| Shape | Route | Notes |
| --- | --- | --- |
| Native usage | `GET /v1/usage` | Complete normalized snapshot (same schema as below). |
| Native subscription | `GET /v1/subscription` | Plan, period, allowance and rolling windows with ISO resets. |
| `quota-v1` | `GET /v1/quota` | Consumed by `@slkiser/opencode-quota` in `remote-api` mode. |
| OpenRouter key | `GET /v1/key` | `limit`, `limit_remaining`, `usage`; consumed by the same plugin's `openrouter-key-v1` format. |
| OpenRouter credits | `GET /v1/credits` | `total_credits` and `total_usage`. |
| Codex WHAM | `GET /backend-api/wham/usage` | Public listener only. The TLS backend relay keeps its pass-through behavior. |
| Codex WHAM aliases | `GET /backend-api/codex/usage`, `/api/codex/usage`, `/wham/usage`, `/codex/usage` | Same body as the WHAM route, answered directly because Codex rejects redirects. |
| Codex provider spend | `GET /v1/usage/me` | Monthly spend document read by a Codex `usage_url`. `404 usage_unavailable` for an allowance that is not monthly. |
| Anthropic OAuth | `GET /api/oauth/usage` | `five_hour`, `seven_day` and model-specific slots when a window exists. |
| DeepSeek balance | `GET /user/balance` | Period allowance as granted balance, wallet and provider credit as topped-up. |
| LiteLLM key | `GET /key/info` | Spend, budget and reset time. |
| Z.ai quota | `GET /api/monitor/usage/quota/limit` | Provider windows only; an empty `limits` array when none is reported. |
| GitHub Copilot | `GET /copilot_internal/user` | `percent_remaining` only; absolute entitlement is not invented. |
| Gemini CLI | `POST /v1internal:retrieveUserQuota` | One bucket with the tightest remaining fraction across plan and provider windows, carrying that window's reset. |
| Discovery | `GET /.well-known/llm-provider.json` | Public, unauthenticated capability document. |

### `quota-v1`

`GET /v1/quota` returns only the keys that parser accepts:

```json
{
  "version": "quota-v1",
  "entries": [
    {
      "kind": "percent",
      "name": "Provider 5 hours",
      "resultType": "quota",
      "percentRemaining": 82,
      "resetTimeIso": "2026-12-06T23:00:00Z",
      "observedAtIso": "2026-12-06T18:00:00Z"
    },
    {
      "kind": "value",
      "name": "Wallet",
      "resultType": "balance",
      "value": "24.80 USD",
      "observedAtIso": "2026-12-06T18:00:00Z"
    }
  ]
}
```

Names are unique and bounded. When nothing is known, one `status` row says so
instead of returning an empty or invalid document.

### OpenRouter key

```json
{
  "data": {
    "label": "Pro",
    "limit": 30.3,
    "limit_remaining": 24.8,
    "usage": 5.5,
    "limit_reset": "monthly",
    "is_free_tier": false
  }
}
```

`limit` is the total credit envelope for the period: the allowance cap plus the
wallet at its opening balance. `limit_remaining` includes the current wallet and
never exceeds `limit`. `GET /v1/credits` follows the same rule, so
`total_credits - total_usage` is exactly the spendable remaining credit even
when the allowance is exhausted and the wallet pays. `limit_reset` uses
OpenRouter's enum (`daily`, `monthly` or `null`), not the internal period name.
`is_free_tier` is false as soon as any spendable USD balance exists, including a
wallet or provider credit.

## Normalized snapshot

`GET /v1/usage` returns the object every adapter reads:

```json
{
  "version": "multivibe-quota-v1",
  "generatedAt": 1796599200000,
  "subject": {
    "kind": "member",
    "id": "usr_example",
    "label": "Member",
    "application": "opencode",
    "plan": { "mode": "subscription", "name": "Pro", "priceUsd": 20 }
  },
  "period": { "kind": "month", "startsAt": 1796083200000, "resetsAt": 1798675200000 },
  "quota": {
    "blocked": false,
    "reasons": [],
    "credit": {
      "limitUsd": 20,
      "usedUsd": 5.5,
      "coveredUsd": 5.5,
      "allowanceRemainingUsd": 14.5,
      "remainingUsd": 24.8
    },
    "requests": { "limit": 500, "used": 40, "remaining": 460 }
  },
  "windows": [
    {
      "id": "5h",
      "name": "Plan 5 hours",
      "period": "5h",
      "credit": { "limitUsd": 2, "usedUsd": 0.4, "coveredUsd": 0.4, "allowanceRemainingUsd": 1.6, "remainingUsd": 1.6 },
      "resetsAt": 1796606400000,
      "blocked": false,
      "percentRemaining": 80
    }
  ],
  "provider": {
    "fiveHour": { "id": "primary", "name": "Provider 5 hours", "usedPercent": 18, "remainingPercent": 82, "resetsAt": 1796606400000, "windowSeconds": 18000, "accounts": 2 },
    "weekly": { "id": "secondary", "name": "Provider weekly", "usedPercent": 36, "remainingPercent": 64, "windowSeconds": 604800, "accounts": 1 },
    "allowances": []
  },
  "balances": [
    { "label": "Wallet", "unit": "USD", "remaining": 10.3, "source": "wallet" },
    { "label": "Provider balance (USD)", "unit": "USD", "remaining": 12.5, "source": "provider" }
  ],
  "spend": [{ "unit": "USD", "amount": 5.5 }]
}
```

- `quota.credit.remainingUsd` stacks the period allowance and the wallet;
  `allowanceRemainingUsd` is the allowance alone.
- `windows` contains the member's rolling plan windows and a `usage` entry for
  the pay-as-you-go allowance.
- `provider.*` is the binding account for each upstream window: the highest
  used percent across usable accounts, with that account's reset time.
- `balances` sums spendable provider credit by unit and keeps the wallet
  separate.
- `spend` reports the caller's billed usage. A shared-pool view reports the
  provider-account spend snapshots instead; the two are never added together.
  Usage served by an account the member owns is excluded: it runs on the
  member's own upstream credentials, so it never debits their allowance or
  prepaid wallet.

A member key is scoped to accounts that member owns plus accounts explicitly
flagged `sharedPool: true`, because those are the accounts the router can use
for that member. An ownerless account belongs to the operator pool: it serves
environment keys, ownerless (admin) keys, admin sessions and internal jobs, and
is never reported to a member key nor consumable by a member. The surface
therefore never shows another member's owned account, an ownerless operator
account, or the operator's plan to a member. The same rule governs inference:
a member API key or member session only reaches its own and explicitly shared
accounts, and a model with no such account for that caller answers
`503 no_accounts` ("no eligible account configured") instead of silently
spending someone else's quota.

## Inference headers

Successful inference responses from the edge also expose the provider snapshot
as headers, when a window exists:

```
x-multivibe-plan: Pro
x-multivibe-quota-5h-remaining-percent: 82.00
x-multivibe-quota-5h-reset: 2026-12-06T23:00:00Z
x-multivibe-quota-weekly-remaining-percent: 64.00
x-multivibe-quota-monthly-remaining-percent: 39.00
```

Codex parses its own family from the same responses. It follows the same binding
window as the WHAM body, from provider usage snapshots:

```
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

A window MultiVibe does not know is omitted rather than reported as zero. The
three credits headers are always written together, because Codex ignores a
partial credits block. Upstream `x-codex-*` headers are removed before the
MultiVibe values are inserted: a shared upstream account answers with its own
quota family, and relaying it would describe another account's limits.

The edge renders this family from provider usage snapshots. A window enforced
only by plan counters, with no provider snapshot yet, is therefore absent from
the headers while the WHAM body still reports it.

See [codex-quota-compatibility.md](codex-quota-compatibility.md) for the pinned
upstream contract.

OpenAI `x-ratelimit-*` headers are intentionally absent: MultiVibe does not
impose a per-key request budget, so publishing those fields would describe a
limit that is not enforced.

## OpenCode setup

OpenCode itself still needs a quota plugin. Point
`@slkiser/opencode-quota` at the MultiVibe endpoint:

```jsonc
{
  "providers": {
    "custom": [
      {
        "id": "multivibe",
        "providerId": "multivibe",
        "label": "MultiVibe",
        "enabled": true,
        "mode": "remote-api",
        "url": "http://127.0.0.1:1455/v1/quota",
        "format": "quota-v1",
        "apiKeyEnv": "MULTIVIBE_API_KEY",
        "minIntervalMs": 60000
      }
    ]
  }
}
```

Alternatively, configure the OpenRouter format with
`http://127.0.0.1:1455/v1/key` and `format: "openrouter-key-v1"`.

## Honest limits

- Only what MultiVibe already knows is exposed. A custom provider with no
  documented usage endpoint still reports `unsupported` in the dashboard and
  contributes nothing here.
- Upstream Codex, Anthropic, Copilot, Gemini and Z.ai shapes are internal
  interfaces, not stable public APIs. The adapters follow the shapes public
  clients parse today; a client update may require another adapter.
- The Copilot shape has no absolute entitlement or remaining count because the
  normalized snapshot stores percentages, so only `percent_remaining` is
  reported.
- Balance units other than USD are passed through as their own entries rather
  than converted.
- Request accounting comes from MultiVibe traces; provider subscription
  windows come from the background usage monitor, so the two can lag by one
  refresh interval (five minutes by default).

## Validation

```sh
node --import tsx --test src/quota-surface.test.ts src/quota-surface-routes.test.ts
CARGO_TARGET_DIR=/tmp/multivibe-quota-cargo cargo test -p multivibe-v1-edge quota_surface --lib
CARGO_TARGET_DIR=/tmp/multivibe-quota-cargo cargo test -p multivibe-v1-edge headers --lib
```

The router test starts a real Express listener on an ephemeral port. It probes
every route with a configured key, and probes `/v1/quota` with a stored member
key and with no key. The Rust tests cover authorization, forwarding, the
quota-exhaustion exemption, response-header impersonation stripping and the TLS
relay's pass-through of `/backend-api/wham/usage`. During development the
`quota-v1` and `openrouter-key-v1` projections were also fed to the real
`@slkiser/opencode-quota` 6.3.0 remote parser, which accepted both; that
external check is not a repository test.
