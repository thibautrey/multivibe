# Zero-downtime deploys (blue-green)

Redeploying the instance must not drop a running generation, a voice session or
the dashboard. The single-container setup cannot do that: `docker compose up -d`
stops the container that owns port 1455 and only then starts the new one, so
every connection in the gap is refused and every stream in flight is lost.

Blue-green fixes it with two application containers behind one proxy:

```
                    ┌───────────────────────────────┐
   1455 (http/ws) ──►│ multivibe-proxy (nginx)       │──► multivibe-blue   1455
   1457 (relay)  ──►│ active.conf: set $mv_app …    │      or
                    └───────────────────────────────┘      multivibe-green  1455
                                     same ./data, one writer at a time
```

* `multivibe-proxy` owns the public sockets for the whole life of the host.
* `multivibe-blue` and `multivibe-green` are the same image, same `./data`, same
  env; only one of them serves at a time.
* `deploy/bluegreen/nginx/active.conf` names the colour the proxy sends traffic
  to. It is one line and changing it is a graceful `nginx -s reload`.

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
4. Rewrites `active.conf`, `nginx -t`, `nginx -s reload`. New connections go to
   the new colour; connections already proxied stay on the old one and finish
   normally. Idle client keepalives close after 5 s, so the switch is complete
   in a few seconds without touching a live response.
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
