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
