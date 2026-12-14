# Dynamic capacity: fair sharing from what the runtime reports

A shared runtime has one real capacity. When several members use it at the same
time, the useful question is not "how many requests may each member run" in the
abstract, but "how much of what the runtime still has should each member get
right now". This document defines an optional mode that answers it from the
runtime's own measurements.

The mode is off by default. Without it, a member's limit is only the static
`maxConcurrentRequests` cap, and an uncapped member competes for the runtime on
a first-come basis.

## The runtime contract

An account may already declare a `capacityProfile.metricsUrl`. When it does, the
edge polls that URL and accepts either:

- a JSON object with the fields below, or
- a Prometheus text exposition (the format vLLM, SGLang and most inference
  servers already export).

The edge treats the two numbers as **load**, not as a declaration of capacity:

| Field | JSON keys | Prometheus names | Meaning |
| --- | --- | --- | --- |
| ceiling | `maxConcurrent`, `max_concurrent` | `multivibe_max_concurrent` | Optional. How many requests the runtime can run at once. Absent keeps the account's declared `maxConcurrent`. |
| in flight | `inFlight`, `in_flight`, `requestsRunning`, `requests_running` | `vllm:num_requests_running`, `sglang:num_running_reqs`, `multivibe_in_flight`, `multivibe_requests_running` | Requests the runtime is currently executing. |
| queued | `queued`, `queueDepth`, `queue_depth`, `requestsWaiting`, `requests_waiting` | `vllm:num_requests_waiting`, `sglang:num_queue_reqs`, `multivibe_queued`, `multivibe_requests_waiting` | Requests the runtime has accepted but not started. |

Prometheus series are summed across labels, so one process that exposes a
series per engine or model reports the endpoint's total. Unknown names are
ignored. A fractional or negative count is refused rather than rounded: a count
that is not a count must not become a limit.

Example JSON, served by a runtime that chooses to publish a purpose-built
endpoint:

```json
{ "maxConcurrent": 16, "inFlight": 4, "queued": 0 }
```

Example Prometheus exposition, which most OpenAI-compatible runtimes already
provide:

```text
vllm:num_requests_running{engine="0",model_name="model"} 4.0
vllm:num_requests_waiting{engine="0",model_name="model"} 0.0
```

A probe that fails, times out or returns a body with none of the fields above
changes nothing: the last observation keeps its ceiling and its load. A body
with a load figure but no ceiling keeps the declared ceiling and refreshes the
load, so a throughput-only sample never erases what is known about the queue.
Silence is not evidence of free capacity.

An account that already serves an OpenAI-compatible runtime usually only needs
its metrics URL pointed at the endpoint that runtime exposes:

```json
{
  "capacityProfile": {
    "maxConcurrent": 16,
    "metricsUrl": "https://runtime.example.com/metrics"
  }
}
```

`maxConcurrent` stays useful because most runtimes report their load, not their
configured batch size. When the runtime does report `multivibe_max_concurrent`,
that value wins.

## The fair-share calculation

Every inference request from a member is counted per dashboard user, across all
of that member's API keys. When `DYNAMIC_FAIR_SHARE` is enabled and a request
targets at least one **shared** account (an account with no owner) whose metrics
are fresh, the edge computes:

```text
headroom        = ceiling - inFlight - queued        (per account, summed)
active members  = members with an in-flight request  (plus this one if new)
member limit    = max(1, headroom / active members)   if headroom > 0
member limit    = 0                                   otherwise
```

`inFlight` and `queued` come from the last sample. When a sample is stale, the
last measured headroom is kept: a probe that stops answering does not mean the
runtime emptied. An account that never reported a load figure contributes
nothing to the share, so the mode stays inert instead of guessing.

A member's static `maxConcurrentRequests`, when set, is applied as a ceiling on
top of the dynamic share: `min(static cap, dynamic share)`. A member with no
static cap only has the dynamic share.

The consequences are deliberate:

- **An idle member does not dilute anyone.** Only members with an in-flight
  request count. When a member begins working, the share shrinks and the others
  stop starting new work; requests already running are never cut off.
- **The runtime's own queue is treated as occupied capacity.** `queued` is
  subtracted from the ceiling, so a runtime with a full queue admits nobody new
  until it drains. The edge keeps those requests in its own queue, where it can
  apply fairness, instead of pushing them into a first-come runtime queue.
- **A zero headroom admits nobody new.** The edge does not invent a slot when
  the runtime says it has none.
- **Only shared accounts participate.** A member's own provider account is not
  a pool, and dividing its capacity with peers would break the isolation that
  puts the account there in the first place.

Requests beyond the share wait, in arrival order for that member, rather than
failing. They are served as soon as a slot frees; the capacity probe wakes every
waiter after each sample, so a sample that frees headroom takes effect without
waiting for an unrelated request to end.

### Administrator priority

An administrator's requests are the priority class. They are exempt from the
member share and from the per-application fair share: they are never counted in
the denominator, never wait behind a member slot, and a static cap set on the
administrator's own account is ignored. They remain subject to the runtime's
physical capacity, because no policy can invent a slot.

Members collectively may use `MEMBER_CAPACITY_SHARE` of the measured headroom
(half by default), rounded down: on a runtime small enough that the reserve is
the whole remainder, members get no slot rather than a slot taken from the
reserve. The remainder is the administrator's reserve. It stays unused
while no administrator is working, which is the price of guaranteeing it at all
times: a share that could be borrowed back would not be a reserve. Set the share
to `1.0` to disable the reservation, or to `0` to keep the runtime entirely for
administrators.

Host keys carry no member identity and are already in the priority class.

### Worked example

A shared runtime declares 16 slots, reports 4 running and no queue, and three
members are active:

```text
headroom = 16 - 4 - 0 = 12
share    = max(1, 12 / 3) = 4
```

Each member may hold up to four requests. A fourth member arriving makes the
share 3, and new requests wait until the running ones finish; no running request
is interrupted. If the runtime then reports 12 running and 4 queued, headroom is
zero and every new request waits at the edge until the runtime drains.

## Configuration

| Setting | Where | Default | Effect |
| --- | --- | --- | --- |
| `capacityProfile.maxConcurrent` | account | provider default | Ceiling when the runtime does not report one. |
| `capacityProfile.metricsUrl` | account | none | Where the edge reads the load. JSON or Prometheus. |
| `DYNAMIC_FAIR_SHARE` | environment | `false` | Enables the calculation above. |
| `CAPACITY_PROBE_INTERVAL_MS` | environment | `30000` | Probe cadence, minimum `1000`. Set it to a few seconds for a responsive share. |
| `USER_CONCURRENCY_MAX_WAIT_MS` | environment | `600000` | How long a queued request waits before a `429`. `0` waits until a slot frees. |
| `MEMBER_CAPACITY_SHARE` | environment | `0.5` | Fraction of the headroom members may use; the rest is the administrator reserve. `1.0` disables it. |

A request may shorten its own wait with `X-MultiVibe-Max-Wait-Ms`, including
`0` to fail fast; the value never exceeds the operator's bound. That same header
also bounds the account-level inline admission wait, where the edge clamps it to
55 seconds; the member queue is not clamped, because it is server-side waiting
rather than an upstream call. With the dynamic mode on and no header, the
account admission also waits, up to the smaller of
`USER_CONCURRENCY_MAX_WAIT_MS` and that 55-second limit, so two members racing
for the last slot do not turn the loser into a `429`.

At most 64 requests may wait per member. Beyond that the edge answers
`429 user_concurrency_queue_full` instead of holding more connections and
bodies. The cap is per edge process, like every other admission counter.

## What an operator can observe

`GET /admin/admission/state` reports:

- `dynamicFairShare.enabled` and the probe interval;
- per account: `ceiling`, `inFlight`, `queued`, `headroom` and `stale`;
- per capped member: `limit`, `active` and `waiting`.

An account whose measurement is stale is flagged rather than silently widened.

## Boundaries

- **Per process.** Like the rest of admission, the share is computed in memory
  by each edge process. A deployment with several replicas must account for the
  fact that each one divides the runtime independently.
- **Per request.** The share is resolved against the shared accounts the route
  can reach. A host that routes different models to different runtimes gives
  each request the capacity of its own route set. If a model is reachable
  through both the shared pool and a member's own account, the request is still
  accounted against the shared pool: the edge does not know which account wins
  until it selects one.
- **Host keys.** A request authenticated by an environment or host key carries
  no member identity, so it is not divided: the runtime still counts it in
  `inFlight` and `queued`, which means it reduces everyone's headroom but is not
  itself throttled by the share. Dashboard users with the `admin` role are in
  the same priority class by role, not by key.
- **Reserved capacity is idle when no administrator works.** Members are capped
  at their share even then; the alternative would be a reserve that disappears
  exactly when it is most useful.
- **Cloudflare.** A proxied client cannot hold a connection open forever: an
  idle response is closed after about 100 seconds. A queue longer than that may
  be cut by the proxy, not by the edge.
- **Deferred jobs.** Replayed jobs are scheduled by the job worker and do not
  enter the member queue; their concurrency is bounded by the job scheduler
  instead. This keeps a parked job from holding a worker permit for the whole
  wait.
- **Preflight.** `POST /v1/admission` reports the account-level decision. It
  does not reserve or report the member share; the request itself is the
  authority on that.
- **Runtimes without metrics.** The mode is a no-op until `metricsUrl` answers;
  the static cap, the declared ceiling and the account-level admission still
  apply.
