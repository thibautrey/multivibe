# OpenCode plug-and-play provider

OpenCode can discover a provider from a well-known document, authenticate it
with a command, and refresh its configuration from an authenticated endpoint.
This page describes the MultiVibe side of that contract: what the instance
serves, what OpenCode does with it, and what a remote configuration is not
allowed to do.

## Connect an OpenCode client

On the machine that runs OpenCode:

```sh
opencode auth login https://app.example.com
```

Replace the origin with the MultiVibe instance the client should use. The
command:

1. fetches `<origin>/.well-known/opencode`;
2. runs the `auth.command` the manifest declares, which opens a browser page on
   the instance and prints a one-time code in the terminal;
3. waits for the member to sign in and enter that code on the page, then
   approve or reject the login;
4. stores the issued API key as the connection credential and writes the same
   key to `~/.config/multivibe/opencode.json` (`0600`) for local plugins.

The approval page is `<origin>/opencode/device`. It never takes the code from
the URL: a prefilled code would let a link get an attacker's pending login
approved by a signed-in member, so the code must be typed from the terminal that
asked for it. Approving creates an API key in the `opencode` application, owned
by the signed-in member. Revoke it from the dashboard like any other key; the
next `opencode auth login` issues a new one. An administrator session without a
member id approves a pool key instead.

Node 18 or newer is required, because the auth command is a small Node program
that implements the device flow. Every OpenCode install method that ships the
CLI also ships Node.

## What the instance serves

| Route | Authentication | Purpose |
| --- | --- | --- |
| `GET /.well-known/opencode` | none | Discovery manifest: `auth` command and the `remote_config` URL |
| `POST /.well-known/opencode/device` | none, rate limited | Starts a device authorization |
| `POST /.well-known/opencode/device/token` | none, rate limited | Polls it; returns the API key exactly once |
| `GET /opencode/device` | none (the page itself) | Browser page that approves or rejects a pending login |
| `POST /admin/opencode/device/approve` | dashboard session | Issues the key and binds it to the pending login |
| `POST /admin/opencode/device/deny` | dashboard session | Rejects the pending login |
| `GET /v1/opencode/config` | MultiVibe API key | The provider configuration OpenCode merges |

The manifest is public on purpose: a client must be able to discover how to
authenticate before it has a credential. It carries no secret, and the
credential reference it names (`{env:MULTIVIBE_API_KEY}`) is substituted by
OpenCode from the stored connection.

Device creation and polling have separate budgets, and a pending code is polled
at most once per declared interval. Requests are counted globally rather than
per client address, because the control plane only ever sees its loopback peer
and cannot trust a forwarded address for authentication-adjacent limits.

`GET /v1/opencode/config` rebuilds the document on every request:

- the provider id is `multivibe`, and models are referenced as
  `multivibe/<model-id>`;
- `settings.baseURL` points at the instance's `/v1` surface;
- models come from the same catalog and per-member visibility rules as
  `GET /v1/models`, so a member never sees a model their key cannot call;
- non-chat entries (embeddings, speech, rerankers) are dropped so the model
  picker stays usable;
- context and output limits, reasoning support, tool support and modalities are
  copied from the catalog metadata when the upstream account reports them;
- reasoning effort levels, toggle and thinking budgets are copied into OpenCode's
  native reasoning capability, so OpenCode generates the selectable effort
  variants instead of treating the model as reasoning-capable with no levels.
  This includes a model or alias's `auto` level when it advertises one; see
  [Automatic reasoning effort](reasoning-auto.md).

The advertised origin follows the request: `X-Forwarded-Proto` when a proxy
reports the scheme, `http` for a loopback host, and `https` for any public host,
because the control plane itself is always reached over loopback and would
otherwise report `http` for a public HTTPS instance. Pin
`MULTIVIBE_OPENCODE_ORIGIN` when the instance sits behind a proxy that rewrites
`Host`, when it is served over plain HTTP on a non-loopback name (a LAN
hostname, for example), or when it terminates TLS itself: a directly reachable
instance lets the caller set `X-Forwarded-Proto`.

## Provider precedence

A remote document is merged as an integration, not as the last word. A
`providers.multivibe` block in the user's `opencode.json` overrides the
delivered endpoint, headers and settings, while models merge by id. This is what
lets an installation that already writes a local `multivibe` provider (for
example a desktop host) keep its own endpoint: the discovery flow adds the
catalog it is missing instead of silently repointing an existing connection.

## Refresh and failure behavior

The generated auth command treats `429` and `5xx` from the polling endpoint as
transient: it waits for `Retry-After` (or five seconds) and keeps polling until
the code expires, so a busy instance never leaves an approved login without its
key.

OpenCode polls its sources every ten minutes and caches the last valid
configuration. A configuration fetch that fails keeps the previous providers
and models, so a brief control-plane outage does not remove the provider from
the client. Each fetch uses a 15-second timeout.

The control plane resolves the model list through the Rust edge with the
caller's key. The edge already filters models by key owner, so the config
endpoint never re-implements model policy.

## Security model

A remote configuration is deliberately narrow. OpenCode only reads a subset of
keys from it:

| Accepted | Rejected |
| --- | --- |
| `providers` | `plugins` |
| remote `mcp` servers | commands, agents, skills |
| `policies` | default `model`, `default_agent` |
| `websearch` | credentials, environment variables |

Any `env` or `settings` credential in the delivered document is dropped: the
connection created by the device flow supplies the key, and the provider cannot
name a different one. A provider therefore cannot use the configuration channel
to load code, run a command or read unrelated local variables on the client.

The default model is not part of the accepted subset either. A member chooses it
once in OpenCode, or the instance documents a recommended one; the provider
cannot set it silently.

The provider package name, the `providers` document shape and the remote-config
allow-list were verified against OpenCode 2.4.3: a real `opencode auth login`
completed the flow and `opencode models` listed the delivered models.

## Tests

```sh
npx tsx --test src/opencode-provisioning.test.ts
```

The tests cover the manifest shape, the chosen scheme and origin, the generated
auth command, the device authorization lifecycle (pending, paced polling,
approved once, replayed, expired, denied), the projection of catalog entries onto
OpenCode model fields, key ownership, an anonymous approval, a denial that mints
nothing, the anti-framing headers, and an end-to-end run of the generated
command against a local instance.
