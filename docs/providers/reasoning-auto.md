# Automatic reasoning effort (`auto`)

MultiVibe can advertise a special `auto` effort level next to the concrete
reasoning levels of a model or alias. When a client sends `auto`, the edge asks
a configured classifier model to choose one of that model's concrete levels
before forwarding the request upstream. Clients do not need any custom code:
`auto` travels through the same reasoning metadata and request fields as
`low`, `medium` or `high`.

## Enable it on an alias

Add `auto` to the alias's `reasoning_options` effort values and configure the
classifier in the account store settings:

```json
{
  "modelAliases": [
    {
      "schemaVersion": 2,
      "id": "example-model",
      "enabled": true,
      "defaults": {
        "capabilities": {
          "supports_reasoning": true,
          "reasoning_options": [
            { "type": "effort", "values": ["auto", "none", "low", "medium", "high", "max"] }
          ],
          "default_reasoning_level": "high"
        }
      },
      "rules": [
        { "id": "primary", "candidates": [{ "model": "upstream-model" }] }
      ]
    }
  ],
  "settings": {
    "autoReasoning": {
      "classifierModel": "decision-model-alias",
      "timeoutMs": 10000
    }
  }
}
```

`classifierModel` names an exposed alias or model that serves the Decisions
contract. The existing System One adapter aliases work here. `timeoutMs` is
optional, defaults to `10000`, and is clamped to `500..60000`.

## Request behaviour

- Chat Completions: `reasoning_effort: "auto"` is resolved to the chosen
  concrete level before the payload reaches the provider.
- Responses: `reasoning.effort: "auto"` is resolved the same way.
- The classifier receives the latest user message (Chat `messages`, Responses
  `input` or Anthropic `messages`) as evidence, truncated to 8000 characters.
  It returns a typed `choice` answer named `effort`, restricted to the concrete
  levels advertised by the model (everything except `auto`).
- The decision is cached per application, session, model, classifier and latest
  user message for 30 minutes, so tool-call continuations with the same user
  message reuse one classification while a new user question is classified
  again.
- If the classifier is not configured, times out, errors or returns an
  unexpected value, the request continues with the alias's
  `default_reasoning_level` when that level is still advertised (otherwise
  `medium`, then `low`, `high`, or the first advertised concrete level).
- Requests marked `confidential_verified` use the safe fallback without
  contacting the classifier.

## Client exposure

The edge advertises `auto` in `GET /v1/models` metadata, the native Codex model
list's `supported_reasoning_levels`, and OpenCode's remote configuration
(`capabilities.reasoning.effort`). Any client that builds its reasoning picker
from those fields shows the level automatically.

## Automatic alias without an effort field

A client can also name a dedicated alias such as `example-model-auto` and omit
the reasoning level entirely. An alias whose id ends in `-auto`, or any alias
that advertises `auto`, is classified on the first request of a session. The
edge asks the configured `classifierModel` for a concrete level, then applies
that level to the request and uses it to pick the matching alias rule. The
choice is cached per application, session and alias for the cache lifetime, so
later user messages in the same session reuse the selected model variant
without another classifier call. Requests without a session id keep the
per-prompt cache behaviour instead.

Alias rules with a `match.efforts` list route the chosen level to a variant
model:

```json
{
  "schemaVersion": 2,
  "id": "example-model-auto",
  "enabled": true,
  "defaults": {
    "capabilities": {
      "reasoning_options": [
        { "type": "effort", "values": ["auto", "none", "low", "medium", "high", "max"] }
      ],
      "default_reasoning_level": "medium"
    }
  },
  "rules": [
    {
      "id": "lite",
      "match": { "efforts": ["none", "low"] },
      "candidates": [{ "model": "example-model-lite" }]
    },
    {
      "id": "ultra",
      "match": { "efforts": ["high", "max"] },
      "candidates": [{ "model": "example-model-ultra" }]
    },
    {
      "id": "fallback",
      "candidates": [{ "model": "example-model" }]
    }
  ]
}
```

A candidate may name another enabled alias (for example a separate weightless
variant); the edge resolves that alias recursively while preserving the chosen
effort for its rules. If the classifier is unavailable or answers a level that
was not offered, the alias fallback applies as above.
