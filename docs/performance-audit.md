# Performance audit — request path, CPU, memory and disk

Status: audit of the current tree. Line numbers refer to this tree and drift
with commits; function and symbol names are the stable reference. One hot-path fix is included (see
[Landed changes](#landed-changes)); everything else below is a prioritized,
evidence-backed backlog.

Scope: every HTTP surface in the repository.

| Surface | Owner | Handles |
| --- | --- | --- |
| `/v1/*`, `/messages`, `/responses`, `/chat/completions`, `/images/*`, `/embeddings`, `/decisions`, `/realtime*`, `/models` | `rust/v1-edge` | All public inference, streaming and realtime traffic |
| `/admin/*`, `/internal/*`, `/unsubscribe/*`, static dashboard | `src/server.ts` + `src/routes/**` | Control plane, dashboard, SDK adapter |
| `/v1/*` marketplace | `services/marketplace` | Payments broker |

The inference hot path is the Rust edge, so the audit weights it accordingly:
the Node control plane receives dashboard traffic, not inference traffic.

## How the numbers were produced

All timings were measured on the audit machine (12 logical cores, 64 GiB RAM,
aarch64) with `cargo test --release -p multivibe-v1-edge`, against a synthetic
store shaped like a mid-size tenant: **40 provider accounts, 2 000 dashboard
users, 300 proxy API keys, 30 model aliases**, serialised size **0.88 MiB**.

The end-to-end run discovers one model per mock account (40 models), which keeps
the baseline *conservative*: the `cached_exposed_models` entry in the
per-operation table measures the same rebuild with **1 200 models** (3.7 ms), so a
tenant with a large catalog was worse than the 833 req/s quoted below.

The end-to-end loop starts the real `build_router(EdgeState)`, points every
account at a mock upstream that answers `/v1/models` and `/v1/responses`
instantly, and drives `POST /v1/chat/completions` with concurrency 32 on 8
worker threads. Because the upstream is free, the numbers are the proxy's own
cost — routing, auth, catalog, admission, tracing and response shaping.

```
baseline :  833 req/s   p50 37.16 ms   p95 52.07 ms   p99 75.97 ms   (4 000 requests)
this fix : 9185 req/s   p50  3.39 ms   p95  3.91 ms   p99  5.74 ms   (4 000 requests)
```

**11.0× more throughput and 11.0× lower p50 for the same code path and the same
machine**, before touching streaming, tracing or persistence.

### What that means for 1 M requests/hour

1 M req/h = 278 req/s. At the baseline, serving 278 req/s in steady state burns
`278 × (8 / 833) ≈ 2.7` cores of pure proxy overhead, and every extra replica of
traffic scales linearly. At 10 M req/h the same code needs ≈ 27 cores before any
provider call, and p50 latency stays around 37 ms even though the provider answers
instantly. After the fix the same volume needs ≈ 0.24 core, and p50 is 3.4 ms.

## Implementation status

Landed in `107a14af`, `b26ff397`, `42b01077` and the streaming commit that
follows them. "Open" items are still in the backlog below.

| Finding | Status |
| --- | --- |
| A1 store clones per request | Fixed (`Arc<StoreFile>` + `snapshot_shared`) |
| A2 catalog rebuilt per request | Fixed (memoized per store signature; metadata/pricing published by a background refresher behind `Arc<RwLock<Arc<..>>>`; the rebuild itself is now O(n) through a key→index map instead of O(n²)) |
| A3 catalog signature per request | Fixed (incremental hash, memoized per store generation) |
| A4 payload deep clones | Fixed for the Responses path (`prepared_payload` consumes the body); `chat_tools::ChatTools::prepare` still clones |
| A5 account selection clones | Fixed (`Borrow<Account>`, index-based selection, maps read under the lock) |
| A6 linear authorization scan | Fixed (SHA-256 digest index) |
| A7 blocking JSON/zstd on workers | Fixed for decompress, parse and outbound serialise above a 64 KiB threshold (`EDGE_BLOCKING_JSON_THRESHOLD_BYTES`, capped at 16 MiB). A 16 MiB body now stalls a worker 13.1 → 3.8 ms inbound and 25.1 → 3.9 ms outbound. The 100 MiB default body limit is unchanged by design |
| A8 per-request allocations | Fixed for `header_value`/`normalize_provider`/`cookie_value`/alias keys. The admission metrics mutex is unchanged: it measures 0.03 µs per record, so it is contention-only and not worth a sharded counter at the volumes measured |
| A9 trace journal lock + open per record | Fixed (single writer task, persistent handle, acknowledged) |
| A10 idempotency re-serialisation | Fixed (hashes the raw request bytes and semantic headers; the unsafe-content walk compares case-insensitively without allocating) |
| A11 headroom clone before the size check | Fixed (control keys are spliced into the already-encoded payload; the client handle is only cloned when compression is enabled) |
| A12 body copied per upstream attempt | Fixed (`Bytes`) |
| B1 three SSE decoders per event | Fixed (one decode, parsed payload fanned out) |
| B2 observer without a sink | Fixed (constructed only for a sink or session crediting) |
| B3 decoder allocations | Fixed (ranges into the buffer, one payload copy) |
| B4 usage rewriter per event | Fixed (byte guard, refcounted passthrough, one drain per chunk) |
| B5 quadratic rescans | Fixed (persistent scan cursors) |
| B6/B7 chunk and frame buffers | Fixed (reused buffer, direct writers, byte-identical tests) |
| B8 unconditional keepalive | Fixed (built once, idle-only, resettable) |
| B9 missing upstream idle timeout | Fixed (`STREAM_IDLE_TIMEOUT_MS`, 120 s default) |
| B10 quadratic tool arguments | Fixed |
| B11 realtime voice | Mostly fixed; a protocol conversion still frames and reads back |
| C1 unbounded trace storage | Fixed (rotation confirmed in the container; `entries` and rollups pruned) |
| C2 analytics write amplification | Fixed: counters and per-model rollups are columns updated with one upsert per hour, sample reservoirs moved to rows, the per-batch bucket JSON encode is gone for migrated hours, and a resumable gate backfills existing hours with a per-hour fallback to the legacy blob. Append p50 105 → 72 ms and p90 166 → 85 ms on a 753 KiB blob; reports are deeply identical to the legacy path on a fixture |
| C3 outbox rewritten per trace | Fixed (debounced and serialized) |
| C4 accounts.json flush loop | Fixed (one write per interval, compact JSON, `Set` ids, indexed users) |
| C5 report windows materialised | Fixed (streaming aggregation), and member-scoped `stats` now reads a per-user hourly rollup: 24 h 43.8 → 14.4 ms, 7 d 277.5 → 97.6 ms on a 6.5 M-row fixture where the member owns 15 % of traffic. A test proves the rollup report is deep-equal to the raw scan |
| C6 cache cleared on every insert | Fixed (per-action TTLs) |
| C7 session aggregates | Fixed: the eight values the aggregates read are real columns on `session_reports`, written with the payload; the `json_extract` queries are plain `SUM`/median column queries and `temp_store` is back to MEMORY (SQLite still spills past its 32 MiB in-memory limit). A regression test hardcodes the pre-change output |
| C8 job store fsync/purge scans | Fixed |
| C9 plugin storage | Fixed |
| C10 trace cache maintenance | Fixed |
| D dashboard polling | Fixed, including `/admin/host/menu-bar` (one aggregate instead of an unbounded report: 1.73 s → 109 ms cold, 3 ms warm), `/admin/traces` (filters, ordering, `COUNT(*)` and the page slice in SQLite; header stats from the hourly rollups) and `/admin/proxy-api-keys` (`key-last-used` reads a per-key column maintained at append time, 1.5 s → 2 ms, instead of the whole usage report) |
| E build/deploy configuration | Thin LTO, one codegen unit and mimalloc landed. `panic = "abort"` is deliberately not set: the napi-rs bridge in `proxy-core` unwinds Rust panics into JavaScript errors. Client timeouts remain as they were (the stream idle timeout landed with B9) |

## Endpoint inventory

Route registrations found in the tree (production code, tests excluded):

| Surface | Route entries | Traffic shape | Verdict |
| --- | --- | --- | --- |
| Rust edge — inference (`/v1/responses`, `/v1/chat/completions`, `/v1/messages`, `/v1/responses/compact`, `/v1/embeddings`, `/v1/images/*`, `/v1/decisions`) | 16 (one handler, `/v1` + root aliases) | Every client request | **Hot.** Section A |
| Rust edge — streaming / realtime (`/v1/responses` GET, `/v1/realtime`, `/v1/realtime/calls`, `/v1/realtime/client_secrets`, `/v1/realtime/voices`, `/v1/settings/voices`) | 12 (aliases included) | Per connection | **Hot.** Section B |
| Rust edge — catalog (`/v1/models`, `/v1/models/{id}`, `/api/v1/models*`, `/api/tags`, `/v1/props`, `/version`) | 8 | Polled by every client and the dashboard | **Warm.** Memoized catalog is now shared |
| Rust edge — capacity / admission / jobs (`/v1/capacity`, `/v1/admission`, `/v1/admission/{lease}`, `/v1/jobs*`, `/v1/capacity/events`) | 6 | Polled by clients and the menu bar | Warm; in-memory except job SQLite |
| Rust edge — control (`/health`, `/admin/session`, `/admin/desktop-session`, `/desktop/session`, `/admin/admission/*`, `/admin/dashboard/models`, drain and compression internals, enrollment) | 12 | Low | Cold |
| Rust edge — backend relay (`/backend-api*`, TLS listener only) | 3 | Per relayed request | Pass-through, no per-request state |
| Node control plane — `src/server.ts` (auth, session, menu bar, unsubscribe, static) | 31 | Menu-bar poll every 1 s / 15 s | Partly hot; one poller is cached (`hostCloudStatus`) |
| Node control plane — `src/routes/admin/index.ts` | 92 | Dashboard and per-tab pollers (1.5–60 s) | Section D |
| Node control plane — `src/routes/admin/{users,payments,notifications,model-billing,model-benchmark,subscription-plans}.ts` | 43 | Dashboard | Section D |
| Node control plane — `billing`, `pricing`, `headroom`, `smart-routing`, `audio`, `ai-sdk`, `internal-v1-edge` | 30 | Dashboard, SDK adapter, internal | Section D |
| Node control plane — `src/host/harness-runtime/routes.ts` + `src/host/instance-relay.ts` | 42 | Desktop harness sessions, SSE | Bounded by installed harnesses |
| Marketplace (`services/marketplace`) | separate service | Payments broker calls | Out of the inference path |

**Total ≈ 300 route registrations across ~290 distinct paths**: 234 in the Node
control plane and ~70 entries (~60 paths) in the Rust edge. Everything on the
inference and realtime surfaces goes through one handler in the Rust edge, so
section A applies to all of them; the Node registry is enumerated route by route
in section D, and the remaining (cold) control routes were reviewed and keep only
the per-request costs listed under "Additional control-plane costs".

## Capacity model

| Load | req/s | Cores at baseline | Cores after fix |
| --- | --- | --- | --- |
| 1 M/h | 278 | ~2.7 | ~0.24 |
| 5 M/h | 1 389 | ~13.3 | ~1.2 |
| 10 M/h | 2 778 | ~26.7 | ~2.4 |
| 50 M/h | 13 889 | ~133 | ~12 |

(The figure is the measured CPU time per request divided across 8 workers; real
deployments add TLS, provider latency and streaming, so treat it as a floor.)

Per-operator cost dominates above ~1 M/h: the numbers above scale with the size
of the store document (accounts, users, keys), which is why the first finding
matters more for large tenants than for small ones.

---

# A. Rust edge request path

Ordered by measured impact. Costs are per request unless stated.

## A1. The whole store was deep-cloned twice per request — **fixed**

`rust/v1-edge/src/lib.rs:911` (`AccountStore::snapshot`), called from
`inference_handler` (`:13569`) and again from `proxy_inference` (`:8570`).

```rust
if cached.modified == modified {
    return Ok(cached.data.clone());   // deep clone of every account, user and key
}
```

Measured: **1 809 µs per clone** on the 0.88 MiB store — 2 clones = **3.6 ms of
CPU and ~1.8 MiB of allocation per request**, before any routing work. Because it
scales with the number of accounts and users, a 20 MiB store would cost ~40 ms
per request.

Fixed by caching `Arc<StoreFile>` inside `CachedStore`, adding
`snapshot_shared()`, and using it on the inference, model-listing and proxy
paths. `snapshot()` keeps its signature for the other callers.

## A2. The exposed model catalog was rebuilt from scratch per request — **fixed**

`exposed_models` (`:15072`), `cached_exposed_models` (`:14865`).

```rust
let mut models = static_exposed_models(store, config);
for account in accounts {
    merge_account_models(&mut models, account, &entry.models);  // entry.clone() per model
}
model_metadata::enrich(&mut models);   // per-model lookup against the models.dev catalog
push_alias_models(store, &mut models);
```

Measured: **3 723 µs per request** for 1 200 models, plus
`active_model_accounts` (12.8 µs, clones every account with its tokens, including
`refresh_token` and `opencode_headers`). `upsert_model` (`:14107`) is O(n²) and
allocates two `String`s per comparison via `normalize_model_key` (`:1861`), so a
larger catalog degrades faster than linearly.

Fixed by memoizing the built catalog in `ModelCatalogCache.exposed`
(`Arc<Vec<Value>>`), invalidated by the store signature, and returning the shared
slice to callers.

**Still open:** the rebuild is O(n²) whenever the signature changes, and
`model_metadata::enrich` (`rust/v1-edge/src/model_metadata.rs:48`) does blocking
`std::fs` reads of a file up to 96 MiB **inside a `std::sync::Mutex`**, on a
worker thread, at most every 30 s. With the memo this now hits the refresh path
instead of every request, but it can still stall a worker for hundreds of
milliseconds. Move it to a background `spawn_blocking` task publishing an
`Arc` snapshot, and index the catalog by `(provider, id)`.

## A3. The catalog signature was serialised and hashed per request — partially fixed

`catalog_signature` (`:14362`) built a `serde_json` tree of every account,
SHA-256'd it, then formatted **64 `String`s** with `format!("{byte:02x}")`.
Measured **310 µs/request**; the streaming rewrite (incremental hashing, single
hex buffer) brought it to **148 µs**, and the signature is now memoized per store
generation (a `Weak<StoreFile>` proves the memo's pointer still identifies the
same allocation). Suggested next step: replace the remaining
`account_model_source_signature` call per account in
`model_catalog_missing_accounts` (`:14834`) with the same memoized approach.

## A4. Payload cloning on the request path

- `proxy_inference` clones the parsed body unconditionally at `:8977`, then
  `prepared_payload` (`:7977`) clones again, then
  `normalize_responses_payload`/`object_value` (`:2750`) clones a third time.
  For a 100 KiB conversation that is 200–400 KiB of allocation and thousands of
  small `Value` allocations per request, all discarded after serialisation.
- `chat_tools::ChatTools::prepare` (`src/chat_tools.rs:26`) clones again for the
  chat path.

Fix: take `Value` by value and mutate in place; serialise once and hand the same
`Bytes` to the upstream send. Low risk, meaningful for long contexts.

## A5. Account selection clones credentials

`select_accounts` (`:2119`) calls `.cloned()` on every candidate **three times**
(`candidates`, `effective_pool`, and a fallback `candidates.clone()`), and each
`Account` carries `access_token`, `refresh_token` and a header map. The caller
also clones the global `blocked` and `selected` maps once per route attempt
(`:8723`). Measured **21.5 µs** for 40 accounts, dominated by the clones.

Fix: return indices into `store.accounts` (or `&Account`), take read guards
instead of cloning the maps, and drop the `format!` key in `account_usable`
(`:2036`).

## A6. Authorization is a linear scan with constant-time compares

`authorize` (`:1514`) rebuilds a `Vec` of all configured + stored keys with
cloned strings on every request, then scans it calling
`constant_time_equal`. Measured **30 µs** with 300 keys; it grows linearly, so
5 000 keys becomes ~0.5 ms/request.

Fix: index keys by `SHA-256(presented)` in a `HashMap` and compare the digest
(one hash per request), keeping the constant-time property on the lookup itself.

## A7. Blocking JSON/zstd work on tokio workers

`read_json_body` (`:1691`) buffers the body, optionally zstd-decompresses it
**synchronously** (`:1758`), then parses it synchronously. `serde_json` runs at
roughly 200–500 MB/s, so a 10 MiB body pins a worker for 20–50 ms; the default
allowance is **100 MiB** (`:238`, and `/messages` re-applies the same ceiling at
`:13588`). One client can stall a worker and buffer 100 MiB.

Fix: `spawn_blocking` above a threshold (~64 KiB), lower the default limit, and
apply per-route limits.

## A8. Small per-request allocation storms

Measured or counted per request:

| Item | Count | Cost |
| --- | --- | --- |
| `header_value` returning `Option<String>` (`:1151`) | ~50 calls | 1 `String` each |
| `normalize_provider` returning `String` (`:1778`) | ~15 sites × accounts | 1 `String` each |
| `normalize_model_key` inside alias closures (`:2561`, `:1439`) | per alias, several times | 2 `String`s each |
| `account_model_source_signature` (`:14484`) | 1 per account | JSON + SHA-256 + hex |
| `AdmissionMetrics::record` (`:12779`) | 2 global `std::sync::Mutex` acquisitions | measured 0.03 µs, but a single contended lock |

Fix: `header_value -> Option<&str>`, `normalize_provider -> &'static str`, hoist
normalised keys out of closures, replace the metrics mutex with per-thread
counters merged on read.

## A9. Trace journal: one global lock, one open per record

`TraceSink::record` (`:6995`) takes a process-wide `tokio::Mutex`, builds a large
`json!` map, calls `fs::create_dir_all` and `OpenOptions::open()` **per record**,
then writes twice. It runs **twice per request** (`StreamingTrace::finish`),
i.e. ~2 000 lock acquisitions and 4 000 `open`s/s at 1 M req/h, and the client
response is awaited behind it.

Fix: one writer task owning an open file handle (or `BufWriter` under
`spawn_blocking`), fed by a bounded `mpsc`; check rotation by tracking the size
locally.

## A10. Idempotency re-serialises the whole body

`idempotency::request_hash` (`src/idempotency.rs:402`) serialises body + headers
to hash them, which is a second full serialisation of the request. Only when the
client sends `x-multivibe-idempotency-key`; still worth reusing the bytes
already produced for the upstream send.

## A11. Headroom compression sits on the critical path

`rust/v1-edge/src/headroom.rs:526` clones the body, **then** serialises it, and
only afterwards checks `min_bytes`; on `Applied` it clones again. A skipped
request therefore still pays a clone and a serialise, and an enabled deployment
adds a synchronous sidecar round-trip (3 s timeout) before the first upstream
byte. Fix: pass the already-serialised `Bytes`, and decide on `len()` before
cloning.

## A12. Upstream send copies per attempt

`send_upstream_with_retry` (`:8396`) clones the header map and calls
`body.to_vec()` for every attempt, and the URL is parsed three times per request
(`upstream_url` `:2714`, `validated_upstream_url` `:2703`, and again in the send
path). Use `Bytes` (refcounted) and validate/cache the URL per account.

---

# B. Streaming and realtime

Streaming is where request count × event count multiplies, so per-event costs
matter more than per-request costs here.

## B1. Three SSE decoders and up to five JSON parses per event — **highest streaming priority**

`streaming_response` (`:11061-11077`) feeds the same chunk to three independent
consumers, each with its own `SseDecoder`:

```rust
if let Some(trace) = trace.as_mut() { trace.observe(&chunk); }        // decoder 1, 2 parses/event
if let Some(state) = state.as_mut() { state.observe(&chunk)?; }       // decoder 2, 1 parse/event
observer.push(&chunk);                                                // decoder 3, 2 parses/event
```

`SseTraceObserver::push` (`:6507`) parses the same `data:` payload twice — once
for the terminal check, once inside `inspect_payload`. A 2 000-event answer pays
~10 000 `Value` allocations for bytes that are forwarded verbatim.

Fix: decode once per chunk, fan the parsed events out, and drop the redundant
observer (the passthrough state already tracks terminal state).

## B2. The trace observer runs even when tracing is disabled

The observer is attached unconditionally (`:9460`), but `TraceSink::record`
returns immediately when `path.is_none()` (`:6995`). Without `TRACE_FILE_PATH`
the operator still pays the whole decode/parse cost per event, plus a
`tokio::spawn` per stream. Gate construction and `finish()` on
`sink.path.is_some()` (and on session crediting, which reads usage from the
diagnostics).

## B3. `SseDecoder` copies every line and payload three times

`impl SseDecoder` (`:4192`) allocates a `Vec` per SSE line with `to_vec()` (borrow-checker
workaround), then copies the payload into `self.data`, then `into_owned()` copies
again. Fix: destructure the fields so lines can be borrowed, move the payload out
with `std::mem::take`, and reuse the buffer capacity.

## B4. `UsageCostRewriter` parses and copies every event

`UsageCostRewriter` (`:4501`) copies the event, `join`s its data lines, clones the joined string,
parses it, and drains the buffer — five allocations and one full parse **per
event**, although only `usage` frames can change. Add a cheap
`contains("\"usage\"")` guard, drop the unconditional clone, and drain once per
chunk instead of per event.

## B5. Partial-event rescans are O(n²)

`sse_next_line_from`/`sse_event_boundary` (`:4339`, `:4400`) restart at offset 0
on every push, so an event split across *k* chunks is scanned O(k) times (up to
the 1 MiB event cap). Tool-call argument deltas and `response.completed` are
exactly the events that split. Persist a resume cursor.

## B6. Per-chunk `String → Bytes → Vec → Bytes` copies

The transform path allocates a fresh `String` per chunk (`:10335`), converts it
to `Bytes` (a copy), then feeds the rewriter's `Vec` (another copy). Keep a
reusable output buffer per stream (or `BytesMut::split().freeze()`), and skip
yielding empty frames (`:11068`).

## B7. Frames built with `json!` + `format!` per delta

`sse_frame` (`:4106`) does `format!("event: {}…", value)` on a `json!` value
built per delta, cloning `id`, `model`, `item_id` strings. For text deltas this
is 4–8 allocations and two serialisations per token. Write the hot frame types
into the reusable buffer directly.

## B8. One heartbeat timer per connection, never reset by traffic

`:11040`/`:11053` emit a keepalive every 15 s per connection regardless of
activity, allocating a frame each time, with default `MissedTickBehavior::Burst`
(so a stall produces a burst). Use `sleep_until` reset on each upstream chunk,
precompute the frame, and set `MissedTickBehavior::Skip`.

## B9. No upstream idle timeout on streams

The `select!` in `streaming_response` only watches `upstream.next()` and the
heartbeat. The reqwest client has no `.timeout()` (`:7432`), and
`upstream_timeout` covers headers only. A half-open upstream keeps the generator,
both leases, the decoder buffers (up to 2 MiB), a timer and the socket alive
until the client gives up. Add an idle timeout that fails the stream and releases
leases.

## B10. Quadratic tool-argument accumulation

`:10545` rebuilds the accumulated arguments with
`format!("{previous}{arguments}")` per delta. An 8 KiB argument streamed in 200
deltas copies ~800 KiB. Accumulate in a `String` field and materialise the
`Value` once at the end.

## B11. Realtime voice

- `realtime_voice.rs:2052` re-encodes the transformer's SSE output and parses it
  again (`parse_sse_events` builds a new `SseDecoder` per chunk), roughly
  tripling the text-leg CPU. Return values instead of bytes.
- Per audio frame: base64 decode into a fresh `Vec` (`:1001`), full RMS scan
  converting every sample to `f64` (`:1017`), and an O(n) drain per silent frame
  (`:1047`). Accumulate integer sum-of-squares, decode into a scratch buffer, and
  use an offset instead of `drain`.
- Two `Mutex` acquisitions per text delta (`:2412`) on the cancellation path.

---

# C. Persistence: disk and memory

## C1. The trace journal and the analytics table grow without bound — **disk risk**

- `docker-compose.yml:53` sets `TRACE_FILE_PATH=/data/requests-trace.jsonl`.
- The Rust sink rotates when `TRACE_JOURNAL_MAX_BYTES > 0` (`lib.rs:368`,
  default **0** in the binary). The shipped launchers set 64 MiB
  (`scripts/start-multivibe.sh:13`, `scripts/start-native.mjs:12`), so container
  deployments do rotate; a bare binary run does not.
- The Node consumer (`src/trace-analytics-store.ts:406`) tracks a durable offset
  and only **acknowledges**; it never truncates the live file.
- SQLite `entries` was never pruned — no `DELETE FROM entries` existed, and only
  the `recent` table honoured `TRACE_RETENTION_MAX`. **Fixed:** a retention job
  now prunes `entries`, `entry_revisions`, `usage_buckets`, `buckets_by_key` and
  `buckets` beyond `TRACE_ANALYTICS_RETENTION_DAYS` (default 90, `off` disables),
  anchored to the newest stored trace and bounded per sweep.

At ~700 B per record and 2 records per request, 1 M req/h writes ≈ 1.4 GB/h of
journal **plus** a second copy in `entries` (with indexes), i.e. roughly 60 GB/day
and 1.8 TB/month with no retention policy. Fix: default
`TRACE_JOURNAL_MAX_BYTES` to a real value (e.g. 256 MiB), and add an `entries`
retention job aligned with the reporting horizon.

## C2. `trace-analytics-store.append` rewrites the hour's aggregate blob per trace

`src/trace-analytics-store.ts:314-390` loads, `JSON.parse`s, mutates and
re-`JSON.stringify`s the hour bucket for **every trace**, inside one transaction
with ~14 prepares (one of them *inside* the loop). Buckets carry up to 2 000
latency samples plus per-model TTFT/input-token sample arrays
(`src/traces.ts:482-492`, `:1022-1035`), so a populated bucket is hundreds of KiB
to a few MiB of JSON. At 550 trace rows/s that is hundreds of MB/s of JSON churn
on a single worker thread.

Also `:326` sets `synchronous = FULL` for the journal path and never resets it, so
every later commit fsyncs.

Fix (in order): counters as real columns with `INSERT … ON CONFLICT DO UPDATE`;
samples in a bounded reservoir table instead of JSON arrays; `synchronous =
NORMAL`; hoist `prepare()` calls.

## C3. `team-sync.writeOutbox` rewrites its whole file per completed trace

`src/team-sync.ts:155` awaits `writeOutbox()` per trace, which writes a temp
file, renames and chmods (`:190-192`). At 278 req/s that is 278 rewrites+renames
per second of a document that grows with (instance, hour, principal, provider,
model, project, application) combinations. Fix: debounce to one write per 5–30 s
behind a promise queue (concurrency-safe), or append-only deltas.

## C4. `accounts.json` is rewritten continuously under traffic

`src/store.ts:385-412`: the flush loop is `while (this.dirty)` with no delay, and
every trace marks the document dirty (`recordUserUsage`). Under load the loop
never exits: each iteration re-reads and parses the whole file, then
`JSON.stringify(data, null, 2)` (pretty-printed), writes, renames and chmods.
Documented content includes `accountedTraceIds` (2 000 UUIDs per user,
`src/store.ts:37`) and capped ledgers, so a 20-user document is ~3–4 MiB and each
iteration blocks the event loop for tens of milliseconds.

Fix: keep runtime usage out of the configuration document (SQLite or a separate
compact snapshot), write once per interval instead of in a tight loop, drop the
indentation, and use a `Set` instead of `accountedTraceIds.includes()` +
array copy per trace.

## C5. Report endpoints materialise whole windows

`trace-analytics-store.ts:497` and `:570`: when `userId` is set (every member
dashboard), `stats`/`usage` spread the whole window into an array and
`JSON.parse` every row, inside a worker limited to 384 MB. A one-day member view
at 1 M req/h is ~2 M rows (~1.4 GB of objects). Fix: per-user rollup buckets,
and stream instead of spreading as a stopgap.

## C6. The analytics result cache never survives traffic

`:389` bumps `generation` and clears the cache on **every insert**, so at 550
inserts/s nothing is ever served from cache. `stats({})` (menu bar,
`server.ts:871`) then scans every hour bucket from MIN to MAX. Fix: TTL-only
invalidation (a 5 s stale report is fine) or version per hour, plus default
windows on unbounded reports.

## C7. `sessions` recomputes scope rows with `json_extract` and file-backed temp store

`:695-705` runs seven aggregate queries over `session_reports` per request, each
`json_extract`ing per row, with `temp_store = FILE` (`:70`) — so sorts spill to
disk. Fix: real columns (several already exist) and an in-memory temp store.

## C8. `jobs.ts`: fsync per transition, full-scan purge

`:136-146` sets WAL but never `synchronous`, so it is FULL. `recordBudgetUsage`
runs **per inference request** when a cloud budget rule exists, fsyncing each
time. `purge()` (`:563`) deletes from `job_events` on an unindexed `created_at`,
a full scan of millions of rows every hour. The dispatch query's `OR` predicates
(`:415`) prevent the index from serving the sort. Fix: `synchronous = NORMAL`,
`job_events(created_at)` index, `jobs(status, created_at)` index, and drop the
30-day in-memory payload retention.

## C9. Plugin storage is synchronous SQLite on the request path

`src/module-storage.ts:44-86`: `journal_mode = DELETE` (rollback journal,
default synchronous), a full `kv` scan plus a full `COUNT(*)` on **every `set`**
(`:57`, `:67`), and a `DELETE … OFFSET 9999` subquery on every event. Plugin
hooks run per routed request (`src/router-analytics.ts:11`), so this is several
fsyncs per request on the main thread. Fix: WAL + `synchronous = NORMAL`, index
`kv(expires)`, keep the row count in memory, ring-buffer events by primary key,
and move plugin storage to a worker thread.

## C10. Trace cache maintenance is O(retention) per append

`src/traces.ts:1845-1869` runs a reduce + boolean array + filter + splice over up
to 1 000 entries on every append once full, and compaction rewrites a 1–3 MiB
file every few hundred appends (`:2060-2093`). Fix: a `Map<id, index>` and a ring
buffer; compact only when idle.

---

# D. Control plane endpoints

The control plane no longer proxies inference, but it is polled hard by the
dashboard and the menu-bar app. Top offenders, with the fix that removes the
cost:

| Endpoint | file:line | Cost | Fix |
| --- | --- | --- | --- |
| `GET /admin/headroom` | `headroom-routes.ts:31` | Polled every 1.5 s; Docker ping + state read + edge HTTP + container inspect + `/readyz` probe | Cache 2–5 s; expose the cached snapshot |
| `POST /admin/usage/refresh-stale` | `routes/admin/index.ts:2727` | Every client every 50–60 s; provider HTTPS + token refresh + a store write per account, deduped only API-wide, never per member | Per-owner TTL + in-flight promise; refresh in background; return the cached accounts |
| `GET /admin/cloud` | `routes/admin/index.ts:1808` | 4 Cloud calls, possible key provisioning and settings writes on a GET | Reuse the existing `hostCloudStatus()` cache pattern (`server.ts:572`) |
| `GET /admin/traces` | `routes/admin/index.ts:2069` | Loads, filters, sorts and aggregates the whole window, then slices one page; polled every 10 s | Push `LIMIT/OFFSET` and filters into SQL; compute stats from hour buckets |
| `GET /admin/payments/` | `routes/admin/payments.ts:70` | 3 sequential broker calls **and** a settings write per read (`payments/service.ts:196`) | Never write on GET; parallelise; cache 30–60 s |
| `GET /admin/quota-reset-forecast` | `routes/admin/index.ts:1629` | Third-party call per mount, bypassing the cache that already exists (`CodexQuotaResetForecastCache`, `server.ts:552`) | Serve the cached value |
| `GET /admin/invoices` | `routes/admin/index.ts:1569` | Cloud + per-account invoice fetches, sequential batches of 3 | `Promise.all`; cache per provider set |
| `GET /admin/proxy-api-keys` | `routes/admin/index.ts:1155` | Builds the full usage report (all dimensions, all history) to read `lastUsedAt` | Dedicated `max(at) GROUP BY api_key` query |
| `GET /admin/stats/usage` (member) | `trace-analytics-store.ts:570` | Raw `entries` scan + `JSON.parse` per row | Per-user rollups |
| `GET /admin/coding-economy/tasks/:id` | `task-ledger.ts:211` | Builds the whole 2 000-trace ledger to return one entry | Query that task's traces |
| `GET /admin/models/recommendations`, `POST /admin/modules/models` | `routes/admin/index.ts:871`, `:898` | Edge HTTP + Cloud HTTPS per call, O(models × accounts) filtering, `no-store` | Revision-keyed cache, single index pass |
| `GET /admin/host/menu-bar` | `server.ts:867` | Every 15 s from the menu bar: `getTraceStats()` with no bounds + full account summary | Cache stats by analytics revision |

Cross-cutting: ~35 admin GETs send `cache-control: no-store`, including static
catalogs; `/provider-catalog`, `/config`, `/accounts`, `/model-aliases` send no
caching header at all; `/benchmarks/*` (`max-age=300`) is the only group done
right. The menu-bar activity endpoint (`server.ts:859`, polled every second) is
the model to copy: in-memory, no I/O.

Additional control-plane costs:

- `getCachedUsers()` (`src/store.ts:742`) runs `rollUserPeriods()` and a
  `structuredClone` per user on every call, including inside `resolveAuth`
  (`server.ts:734`) on every admin request. With 2 000 stored trace IDs per user
  that is ~80 KiB per user per call. Fix: id/email maps, memoize per store
  revision, and clone only at the HTTP boundary.
- `DELETE /admin/users/:id` (`routes/admin/users.ts:363`) deletes each owned key
  and account serially with a full-store flush per item.
- `src/ai-sdk/routes.ts:214` clones `listAccounts()` on every adapter request.

---

# E. Build and deployment configuration

| Item | Current | Recommendation |
| --- | --- | --- |
| Release profile | `lto = "thin"`, `codegen-units = 1` | Done. `panic = "abort"` stays off because napi-rs unwinds panics across the FFI boundary |
| Allocator | `mimalloc` as the global allocator | Done |
| Blocking JSON | `spawn_blocking` above 64 KiB (`EDGE_BLOCKING_JSON_THRESHOLD_BYTES`, ceiling `EDGE_BLOCKING_JSON_MAX_THRESHOLD_BYTES`, 16 MiB) | Done |
| Request body limit | 100 MiB default (`lib.rs:238`, `:13588`) | 8–16 MiB default, per-route overrides |
| Upstream client | No `.timeout()` (`lib.rs:7428`) | Add connect/read timeouts plus the streaming idle timeout from B9 |
| Journal rotation | 64 MiB in the shipped launchers, 0 in a bare binary | Set `TRACE_JOURNAL_MAX_BYTES` explicitly when running the binary directly |
| Stream idle timeout | `STREAM_IDLE_TIMEOUT_MS`, 120 s default | Landed with B9 |
| Analytics retention | None on `entries` | Retention job aligned with the reporting horizon |
| SQLite | WAL mostly, but `synchronous=FULL` in jobs/plugin storage and latched in analytics | `NORMAL` everywhere except the journal acknowledgement |

---

# Landed changes

`rust/v1-edge/src/lib.rs` only:

1. `CachedStore` holds `Arc<StoreFile>`; new `snapshot_shared()`; `snapshot()`
   keeps its signature. Used by `inference_handler`, `proxy_inference`,
   `list_models_handler`, `get_model_handler`, `ollama_tags_handler`.
2. `ModelCatalogCache` memoizes the built catalog (`exposed:
   Option<Arc<Vec<Value>>>`) and the signature per store generation
   (`memo_signature`, guarded by a `Weak<StoreFile>` so a reused allocation can
   never serve a stale signature).
3. `catalog_signature` hashes incrementally instead of building a `serde_json`
   tree and formatting 64 hex strings; voice and image-override settings are now
   part of the signature so the memo cannot serve a stale static entry.
4. `exposed_models` keeps building fresh for non-hot callers; the hot path and
   model listing use the memoized shared catalog and clone only the entries they
   emit.
5. Streaming decodes each upstream chunk once into `SseEvent { payload: Option<Value> }`
   and fans the batch out to the trace observer, the passthrough state and the
   transformer; the usage rewriter returns the same `Bytes` when a chunk cannot
   carry usage; keepalive frames are built once and only sent while idle; an
   upstream silent longer than `STREAM_IDLE_TIMEOUT_MS` (120 s default) fails the
   stream and releases its leases.
6. `authorize` indexes keys by SHA-256 digest, account selection borrows instead
   of cloning, the trace journal is written by one task with a persistent handle,
   and `jobs`/plugin SQLite use WAL with `synchronous = NORMAL` and the indexes
   their hot queries need.

Verification:

```
cargo test --release -p multivibe-v1-edge   →  328 passed; 0 failed
cargo build --release -p multivibe-v1-edge  →  Finished
```

| Measurement (mock upstream, 40 accounts / 2 000 users / 40 models) | Before | After |
| --- | --- | --- |
| Throughput, 8 workers, c=32 | 833 req/s | **9 185 req/s** |
| p50 | 37.16 ms | **3.39 ms** |
| p95 | 52.07 ms | **3.91 ms** |
| p99 | 75.97 ms | **5.74 ms** |
| CPU per request (derived) | ~9.6 ms | **~0.87 ms** |

Per-operation measurements used to size the rest of the backlog:

| Operation | Cost |
| --- | --- |
| `StoreFile::clone` (0.88 MiB store) | 1 809 µs |
| `cached_exposed_models` (1 200 models) | 3 723 µs |
| `catalog_signature` (before → after) | 310 µs → 148 µs → memoized |
| `active_model_accounts` | 12.8 µs |
| `authorize` (300 keys) | 30 µs |
| `select_accounts` (40 accounts) | 21.5 µs |
| `prepared_payload` (80 KiB body) | 8.1 µs |
| `chat_completions_to_responses` (80 KiB body) | 39 µs |
| `AdmissionMetrics::record` | 0.03 µs |

Streaming, measured with a temporary probe against the streaming commit:

| Path | Before | After |
| --- | --- | --- |
| Decode + parse, 20 events in one chunk (3 decoders, 5 parses per event) | 1 578 allocations | 226 |
| Same, 40 000 events | 174.6 ms | 25.1 ms |
| Usage-free 20-event chunk through the cost rewriter | 28 allocations, 3 copies | 1 allocation, 0 copies (same `Bytes` handle) |
| `response.output_text.delta` frame | 0.64 µs/token | 0.15 µs/token |
| Chat `content` chunk | 1.27 µs/token | 0.155 µs/token |

Reproduction: the measurement harness was a temporary `#[cfg(test)]` module that
started `build_router(EdgeState)` against a mock upstream and drove 4 000
concurrent `POST /v1/chat/completions` (concurrency 32, 8 worker threads). It is
not committed; the code under test is the production router, so the numbers move
with the code above.

---

# Roadmap

## Phase 1 — remove the remaining per-request ceilings (days)

1. ~~Cache the merged+enriched catalog per signature~~ (done) and make the
   rebuild O(n) with a key→index map (open).
2. Move `model_metadata::enrich` and `model_pricing::lookup` off the request path
   into background tasks publishing `Arc` snapshots.
3. Trace journal through a channel + one writer task; gate trace construction on
   `sink.path.is_some()`.
4. Remove the redundant payload clones and use `Bytes` for the upstream body.
5. `select_accounts` without `Account` clones.
6. `header_value -> &str`, `normalize_provider -> &'static str`, hoisted alias
   keys.

## Phase 2 — streaming and disk (weeks)

7. One SSE decode per chunk, fanned out; guard the usage rewriter; single drain.
8. Idle timeout on streams; resettable keepalive; no `MissedTickBehavior::Burst`.
9. Trace journal rotation default + `entries` retention job.
10. Analytics `append`: counters as columns, bounded sample reservoir,
    `synchronous = NORMAL`, hoisted prepares.
11. Team outbox debounce; `accounts.json` write-once-per-interval and without
    runtime hot data.

## Phase 3 — control plane (weeks)

12. Cache or remove the six polling hotspots (`/admin/headroom`, `cloud`,
    `usage/refresh-stale`, `traces`, `payments`, `quota-reset-forecast`).
13. Push filters/pagination/aggregation into SQL for traces, sessions, stats,
    coding economy.
14. Per-user rollups so member dashboards stop scanning raw entries.
15. `synchronous = NORMAL` + indexes in `jobs.ts` and `module-storage.ts`; move
    plugin storage off the main thread.

## Phase 4 — platform

16. Release profile + mimalloc.
17. Lower body limits, add client timeouts, add per-route limits.
18. Re-run the harness in CI (a `bench` target with the numbers above as a
    regression guard) so a new per-request clone cannot land unnoticed.
