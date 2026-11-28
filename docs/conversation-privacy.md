# Conversation content privacy

MultiVibe is a proxy: a prompt is necessarily visible in memory while it is
forwarded to the selected provider. This document states what the instance may
persist, and what it guarantees to the members whose traffic it serves.

## Guarantee

Conversation content is never written to the instance's storage. That covers:

- request bodies (messages, prompts, images, tool results) and response bodies;
- the trace journal (`TRACE_FILE_PATH`);
- the durable analytics index (`TRACE_ANALYTICS_DB_PATH`);
- the deferred-job database (`JOBS_DB_PATH`).

There is no environment switch to re-enable body capture. The previous
`TRACE_INCLUDE_BODY` option is gone, so an operator cannot turn member content
on for a whole instance. `materializeTrace` also removes a body if a future
caller tries to smuggle one in through a trace object.

## What is recorded

Only metadata needed to operate and bill the instance:

- request identity (application, API key id, owning user, client request id);
- routing (provider, requested and resolved model, account, rule, decision);
- usage (input, cached input, output, reasoning and total tokens), cost and
  pricing version;
- timing and outcome (latency, TTFT, HTTP status, error codes);
- optional sanitized request headers when `TRACE_INCLUDE_HEADERS` is enabled.
  Authorization, cookies and API keys are dropped before persistence.

The dashboard shows this metadata to instance administrators. It cannot show a
prompt or a completion because none is stored.

## Legacy journals

Older builds could capture a request body. Traces are normalized when they are
read, and `stripConversationBody` removes any `requestBody` field from a trace
window, a single trace lookup and an export. A legacy journal therefore does
not re-expose old content through the dashboard, the detail view or
`/admin/traces/export.zip`. Deleting the old journal is still recommended when
it was written by such a build.

## Deferred jobs

`/v1/jobs` accepts deferred execution. A deferred request and its result are
kept in the worker process's memory for as long as the job lives, and are never
written to SQLite. The database stores routing and state metadata only, and
`PRAGMA user_version = 2` nulls the columns that older releases filled. A
restart cannot replay a job whose body is gone, so pending, retried and leased
jobs are expired with an explicit error instead of being sent upstream empty.
This trades restart durability for the guarantee that an offline copy of the
database cannot reveal a conversation.

## Native histories and the relay

Connected harness histories (Codex, Claude Code, OpenCode, Pi, Hermes, Gemini)
stay in their native files on the host that runs them. The Personal Relay reads
them for a paired device after that device authenticates, and does not upload
them to the instance. The instance's trace journal only receives usage
metadata. A host operator can always read files on the machine they own; that
is outside the instance's control and is not an instance-stored copy.

## Installed modules

Lifecycle modules receive the request body at `request.received` because that is
how routing, compression and classification plugins work. The instance's own
storage never keeps that body, but an installed module owns its private storage
and could write it there. Module storage is isolated per plugin and is not
encrypted against the machine operator (see
[Plugin storage and sandbox](plugin-storage.md)). Install only modules whose
behaviour you trust; the guarantee in this document covers the built-in trace,
analytics and job stores.

## Stronger execution privacy

For a request that must also stay unreadable by the operator *in flight*, use
the existing `confidential_verified` mode. It encrypts the request to an
attested runtime and records neither its body nor a decryptable copy on the
instance. Normal (non-confidential) inference stays visible in memory during
forwarding, as any proxy must be.

## Verification

- `src/request-tracing.test.ts` sends a canary prompt and asserts that the
  recorded trace never contains it, with or without a privacy header.
- `src/jobs.test.ts` asserts that request and result bodies stay out of the
  SQLite file and its WAL, and that a restarted store expires jobs it can no
  longer execute.
- `stripConversationBody` is applied to every trace read path used by the
  dashboard and the export endpoint.
