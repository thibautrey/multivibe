# System One

MultiVibe exposes `POST /v1/systemone` (also `/systemone`), a synchronous JSON contract for typed, probabilistic decisions. It is distinct from [OpenAI Decisions](./openai-decisions.md): the two protocols keep their own request and response schemas, but share authentication, model access rules, admission, account selection and usage accounting.

The normative schema is vendored at [`openapi/systemone/2026-11-12.json`](../../openapi/systemone/2026-11-12.json) (Open System One release 2026-11-12, SHA-256 `a1824400f5a73d0d35ad5bf2c0a3885134bb7c23b29fec53a597c36e82fbae14`).

## Activation

The surface is opt-in per deployment:

```bash
EDGE_SYSTEMONE_ENABLED=1
```

Without it, both routes answer `404 systemone_disabled`. Per-model profiles live in the account store settings, under `systemOne`:

```json
{
  "systemOne": {
    "models": {
      "local-alias-decision": {
        "mode": "adapter",
        "questionTypes": ["noul", "choice", "score"],
        "maxQuestions": 32
      },
      "native-decision": {
        "mode": "native",
        "upstreamModel": "jev-1.14",
        "questionTypes": ["noul", "choice", "score"],
        "maxQuestions": 32
      },
      "disabled-model": { "enabled": false }
    }
  }
}
```

Unknown fields are ignored. A model without a profile uses the adapter defaults (`noul`, `choice`, `score`, 32 questions).

> **Score needs a distribution.** The adapter only accepts a `score` answer when the Decisions endpoint returns the per-level `probabilities` that System One requires. The `local-alias-decision` middleware on Unraid now returns them with the probability-weighted level index (rebuilt 2026-12-04), so its profile enables all three primitives. For any backend that still returns only a scalar `score`, list `["noul", "choice"]` instead: a score question is then rejected with `400 unsupported_question_type`. MultiVibe never invents the missing distribution.

## Execution modes

### `adapter` (default)

Used when the backend implements the typed Decisions contract but not System One, including MultiVibe's `local-alias-decision` over an OpenAI-compatible account. The edge:

1. validates the System One request and maps `noul` → `predicate`, `choice` → `choice`, `score` → `score`;
2. forwards the translated body through the normal Decisions pipeline (account capability, admission, timeouts, cancellation, usage);
3. validates the returned distributions and maps them back to `noul` / `choice` / `score` answers.

Probabilities come from a real scoring endpoint. MultiVibe never fabricates a distribution from generated text, a single winning token or a self-reported LLM confidence.

`state` strings are sent as evidence unchanged; objects and arrays are serialized as JSON text in the Decisions input so no evidence is lost.

### `native`

Used when an account speaks System One directly. Configure the account with `provider: "systemone"` and the **complete** endpoint in `base_url`, for example `https://api.typesafe.ai/v1/systemone`. The edge forwards the body unchanged (only the resolved model name is applied), validates the answer envelope, and relays the response. The endpoint is never derived from a `/models` discovery URL.

Native accounts are selected through the normal model aliases and routing rules. Because a System One endpoint does not expose a model inventory, declare the reachable model with an alias candidate that names the account:

```json
{
  "modelAliases": [{
    "id": "native-decision",
    "enabled": true,
    "rules": [{
      "id": "native-route",
      "candidates": [{ "model": "jev-1.14", "provider": "systemone", "accountIds": ["native-account"] }]
    }]
  }]
}
```

## Contract

Request:

```bash
curl https://multivibe.example/v1/systemone \
  -H "Authorization: Bearer $MULTIVIBE_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "local-alias-decision",
    "state": {"tool": "read", "result": "File not found"},
    "questions": {
      "retry": {"type": "noul", "instructions": "Can a retry fix this error?"},
      "next": {"type": "choice", "criteria": {
        "search": "Find the correct path",
        "ask": "Ask for missing information"}},
      "severity": {"type": "score", "criteria": ["minor", "moderate", "blocking"]}
    }
  }'
```

Response:

```json
{
  "model": "local-alias-decision",
  "answers": {
    "retry": {"type": "noul", "noul": 0.12},
    "next": {"type": "choice", "choice": "search",
      "probabilities": {"search": 0.91, "ask": 0.09}, "confidence": 0.91},
    "severity": {"type": "score", "score": 1.25,
      "legend": {"0": "minor", "1": "moderate", "2": "blocking"},
      "probabilities": {"0": 0.10, "1": 0.55, "2": 0.35}, "confidence": 0.70}
  },
  "usage": {"input_tokens": 145, "output_tokens": 12}
}
```

Rules enforced by the edge:

- `model` must be non-empty; `state` may be a string, object or array (empty string allowed); `questions` is a non-empty object.
- `noul` accepts optional `criteria.true` / `criteria.false`.
- `choice` accepts 2–255 named criteria; `score` accepts 2–10 ordered levels.
- `score` is the probability-weighted level index, not the argmax and not a 0–100 grade.
- Every requested question must be answered exactly once. A refusal or malformed distribution fails the whole request: there are no partial successes.
- Probabilities must be finite and within `[0, 1]`; distributions must sum to 1 within `1e-3`.
- `stream`, deferred execution, `assets`, `reference_date`, `box` and the extraction types are **not supported in P0** and are rejected with `unsupported_parameter` / `unsupported_question_type`.

## Errors

Errors use the Open System One envelope:

```json
{"error":{"type":"invalid_request_error","code":"unsupported_question_type",
  "param":"questions.target.type","message":"Question type not supported by this model."}}
```

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `invalid_request_error`, `unsupported_parameter`, `unsupported_question_type`, `too_many_questions` | Malformed or unsupported request |
| 401 / 403 | `invalid_api_key`, access errors | Authentication or model access |
| 404 | `systemone_disabled` | Surface not enabled for this deployment |
| 413 / 415 | body limit / encoding errors | Shared transport checks |
| 422 | `refused` | The model refused one question; no partial answers |
| 502 | `invalid_upstream_response` | Upstream JSON or distribution failed validation |
| 503 / 504 | `no_accounts`, timeout | No eligible account or upstream timeout |
| 429 | quota / admission | Shared quota and admission controls |

## Accounting and privacy

- The route, resolved model, question count, latency, status, provider and real `input_tokens` / `output_tokens` are recorded.
- Decisions pricing is not reused for System One. System One has no operator price configured in P0, so no cost is reported rather than a fictitious zero.
- `state`, instructions and future assets are never written to logs by default. They are sent only to the selected provider account; there is no implicit cloud fallback.
- The API is not a substitute for tool permissions, sandboxing or user consent.

## Limits (P0)

Not implemented: `box`, image assets, multipart, the text/number/date/time/datetime/duration/list/estimate/forecast extraction types, and the conformance suite. Those require the P1 work in the specification and a model that actually supports them.
