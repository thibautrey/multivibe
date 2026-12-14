# MultiVibe documentation

This directory contains **engineering references** for the source tree. The
maintained user documentation is published at
**[multivibe.cloud/docs](https://multivibe.cloud/docs/)** and generated from the
landing repository's `content/docs/` Markdown.

## Where to write

| Audience | Location |
| --- | --- |
| Operators installing or running MultiVibe | [multivibe.cloud/docs](https://multivibe.cloud/docs/) |
| Contributors changing the gateway | This directory |
| Historical investigations and benchmark reports | [GitHub wiki](https://github.com/thibautrey/multivibe/wiki/Home) |

The public docs source lives in the landing repository under `content/docs/`.
Each page has frontmatter and is rendered with a sidebar, search, table of
contents and a Markdown variant. Its `docs/documentation-site.md` records the
authoring checklist.

## Engineering references

- [`providers/`](providers/) — provider contracts, quota coverage and limitations
- [`plugins-api.md`](plugins-api.md) — plugin manifest, QuickJS WASM sandbox, hooks and migration
- [`plugin-storage.md`](plugin-storage.md) — private plugin storage, backups and retention
- [`audio-plugin.md`](audio-plugin.md) — local GPT-Live-compatible voice service
- [`realtime-voice-gateway.md`](realtime-voice-gateway.md) — Realtime WebRTC and cascaded voice
- [`payments/stripe-marketplace.md`](payments/stripe-marketplace.md) — optional Stripe Connect broker
- [`notifications/email.md`](notifications/email.md) — SMTP, invitations and onboarding email
- [`notifications/in-client.md`](notifications/in-client.md) — notification stream and the OpenCode plugin
- [`security/`](security/) — security review notes
- [`model-memory-compatibility.md`](model-memory-compatibility.md), [`model-memory-estimates.md`](model-memory-estimates.md) — model fit references
- [`dynamic-capacity.md`](dynamic-capacity.md) — optional runtime capacity feed and fair sharing between members
- [`hermes-remote-capacity.md`](hermes-remote-capacity.md) — admission layers, leases and remote capacity
- [`trace-analytics.md`](trace-analytics.md) — trace fields, retention and exports
- [`native-development.md`](native-development.md) — native edge and Host development
- [`harness-compatibility.md`](harness-compatibility.md) — coding-agent compatibility

## Rules

- Use English, neutral examples and the RFC 5737 documentation ranges.
- Never commit private host names, LAN addresses, account identifiers or
  credentials. Operator values belong in an untracked `DEPLOY.local.md`.
- Keep public user instructions on the docs site; keep implementation detail
  here.
- When a behavior changes, update the public docs page and the engineering
  reference together.
