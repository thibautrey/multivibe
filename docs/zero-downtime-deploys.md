# Zero-downtime deploys (blue-green)

Redeploying the instance must not drop a running generation, a voice session or
the dashboard. The single-container setup cannot do that: `docker compose up -d`
stops the container that owns port 1455 and only then starts the new one, so
every connection in the gap is refused and every stream in flight is lost.

Blue-green fixes it with two application containers behind one proxy:

```
                    ┌───────────────────────────────┐
   1455 (http/ws) ──►│ multivibe-proxy (nginx)       │──► multivibe-blue   1455
   1457 (relay)  ──►│ active.conf: $mv_app +        │      or
                    │              $mv_backend (IP) │      multivibe-green  1455
                    └───────────────────────────────┘      same ./data, one writer at a time
```

* `multivibe-proxy` owns the public sockets for the whole life of the host.
* `multivibe-blue` and `multivibe-green` are the same image, same `./data`, same
  env; only one of them serves at a time. Their addresses on the `multivibe`
  network are pinned (`.2` and `.4`; the proxy is `.3`).
* `deploy/bluegreen/nginx/active.conf` names the colour (for the response
  header) and carries the address nginx proxies to. The deploy script writes
  both when it switches colours, so nginx never queries Docker's embedded DNS
  (127.0.0.11) while serving. That resolver failed in bursts on the Unraid host
  under memory pressure (`could not be resolved (110: Operation timed out)`,
  `unexpected DNS response`, `wrong ident …`) and turned into 502s and dropped
  streams. Changing the file is still a graceful `nginx -s reload`; the pinned
  IP also keeps the file valid across a host reboot.

## Rollout

```bash
deploy/bluegreen/deploy.sh              # deploy the current checkout
deploy/bluegreen/deploy.sh origin/main  # fast-forward to that ref first
```

1. Builds `multivibe-app:<BUILD_ID>` from the checkout (`GIT_SHA`/`BUILD_ID` in
   `.env` are bumped first: the image reports them on `/health`).
2. Starts the idle colour on the internal network. Nothing points at it yet.
3. Waits until its `/health` reports the new `buildId` — the new colour has
   loaded the account store and the edge is up before it gets a single request.
4. Rewrites `active.conf` with the new colour and the address inspected from
   that healthy container, then runs `nginx -t`, `nginx -s reload`. New
   connections go to the new colour without a DNS lookup; connections already
   proxied stay on the old one and finish normally. The proxy outlives Bun's
   five-minute idle pool and advertises a
   350 s keep-alive lifetime (the old worker closes idle connections immediately
   when it drains), so clients retire reused sockets before nginx closes them
   and the switch is complete in a few seconds without touching a live response.
5. Calls `POST /admin/drain` on the outgoing colour. The store flushes once and
   then stops writing `accounts.json`: the new colour is now the only writer.
6. `docker stop` on the outgoing colour in the background. Its edge drains the
   sessions and generations it still holds (up to `MULTIVIBE_SHUTDOWN_GRACE_MS`,
   15 min; the container allows 16 min before Docker kills it).

## Why the drain matters

`accounts.json` is rewritten whole from memory by the control plane. Two
instances writing it would each erase the other's work — members, credits,
usage. The freeze step exists only for that: the outgoing colour keeps serving
its drain but never touches the file again.

A request that *finishes* on the outgoing colour after the freeze is accounted
in its memory only and is therefore not written. The deploy keeps a copy of the
document taken just before the switch under `data/handover/`, so the window is
auditable. Keep deploys out of a busy billing moment if that matters; the
alternative — one writer — is what makes the switch safe at all.

Files, traces and analytics are append-mostly and shared without a freeze.

## First migration

```bash
deploy/bluegreen/migrate-once.sh
```

It builds and starts `multivibe-blue`, stops the old single container (the only
interruption this setup ever has: a few seconds, up to 30 for in-flight
requests), starts the proxy, and verifies the served build id. Afterwards the
`multivibe` service in `docker-compose.yml` is retired on that host; the file
stays for anyone running the single-container variant.

## Checking and undoing

```bash
curl -s localhost:1455/health                       # buildId + gitSha of the live colour
curl -sI localhost:1455/ | grep X-Multivibe-Colour  # which colour answered
cat .deploy/active-colour                           # colour currently pointed at
docker ps --filter name=multivibe                   # a draining colour is still listed
```

Rollback is a deploy of the previous commit (`git checkout <sha>` then
`deploy/bluegreen/deploy.sh`): the idle colour is rebuilt from that tree and
takes traffic the same way.

The `multivibe-proxy` container must never be recreated by a `compose down` of
the old file: it lives in its own compose project (`multivibe-bg`).

## Operating a migrated host

- Deploy only with `deploy/bluegreen/deploy.sh`. The single-container `multivibe`
  service in `docker-compose.yml` stays stopped on a migrated host: it wants the
  same 1455 socket as the proxy, and if it ever started it would be a second
  writer of `accounts.json`.
- The proxy mounts its configuration from `.deploy/nginx` (ignored by git, so it
  survives a branch switch in the checkout). Every rollout seeds it from
  `deploy/bluegreen/nginx` and rewrites `active.conf` from the colour currently
  serving, so a rollout that dies before the switch leaves traffic where it was.
  Never delete or replace `.deploy/nginx` under a running proxy: the container
  keeps a stale file handle (`open() "/etc/nginx/nginx.conf" failed (116: Stale
  file handle)`) and every reload fails; recreate the proxy instead:

  ```bash
  docker compose -f docker-compose.bluegreen.yml up -d --no-deps \
    --force-recreate multivibe-proxy
  ```

  The checkout still has to carry `deploy/bluegreen/` and the compose file for
  the next rollout. On 2026-12-11 a branch switch removed them during the first
  migration — mount them from the checkout and the same switch takes the live
  proxy configuration with it, which is exactly what happened.
- One rollout at a time: the alternate colour has to have exited before the next
  one starts (`docker ps --filter name=multivibe`), otherwise the script stops on
  "still running (the previous drain has not finished)".
- After a reboot only the live colour comes back: the drained one was stopped and
  exits on its own.

## What a deploy has to prove

Two measurements taken while the script runs are the evidence that the switch was
cut-free:

- a probe at about 10 requests per second against `/health` for the whole
  rollout: every response 200, none above 1 s;
- a download opened on the live colour *before* the switch: it must finish after
  it, byte-identical to a fresh copy.

Measured on the Unraid instance on 2026-12-11, in both directions
(green→blue and blue→green): 3 016 and 1 763 requests, 100 % 200, worst response
0.54 s / 0.67 s, and a 1.3 MB asset that completed 160 s after it started across
the switch.
