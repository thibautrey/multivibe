# @multivibe/opencode

MultiVibe notifications for the OpenCode terminal UI.

OpenCode has no provider-push channel: a chat completion cannot carry an
out-of-band message without polluting the conversation. This plugin reads the
MultiVibe notification stream with the API key the provisioning flow already
stored, and shows quota and billing warnings as toasts. Warnings and errors also
request a system notification and sound when the terminal is not focused.

## Install

The plugin is the TUI part of an OpenCode plugin package, so it goes in
`cli.json` rather than `opencode.json`:

```json
{
  "plugins": [
    { "package": "@multivibe/opencode", "options": { "baseUrl": "https://app.example.com" } }
  ]
}
```

`baseUrl` is only needed when the key file does not carry one. Credentials are
resolved in this order:

1. plugin options `apiKey` and `baseUrl`;
2. `MULTIVIBE_API_KEY` and `MULTIVIBE_BASE_URL`;
3. `~/.config/multivibe/opencode.json`, written by
   `opencode auth login <origin>` once the instance serves
   `/.well-known/opencode` (see the repository documentation).

## Behavior

- one SSE connection to `<baseUrl>/v1/notifications/stream`;
- the initial snapshot only seeds the seen set, so reconnects never repeat a
  toast;
- a dropped stream retries with a bounded exponential backoff;
- the connection and its timer are released when the plugin unloads.

## Development

```sh
npm --prefix plugins/opencode-multivibe test
```

The tests cover credential precedence, incremental SSE parsing, live delivery,
reconnection and duplicate suppression without an OpenCode runtime.
