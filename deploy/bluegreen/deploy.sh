#!/bin/bash
# Zero-downtime rollout of the self-hosted MultiVibe instance.
#
#   deploy/bluegreen/deploy.sh              # deploy the current checkout
#   deploy/bluegreen/deploy.sh origin/main  # fast-forward to that ref first
#
# What it does, in order:
#   1. build the new image tagged with the commit (multivibe-app:<BUILD_ID>)
#   2. start the idle colour on the internal network (no public port)
#   3. wait until that container reports the new build id on /health
#   4. rewrite nginx's active colour and reload it: responses in flight on the
#      old colour keep flowing, every new request goes to the new colour
#   5. freeze the outgoing store (`POST /admin/drain`): it stops rewriting
#      accounts.json so the new colour is the only writer, then drains the
#      requests it already accepted and exits
#
# Nothing is cut: the proxy never points at a socket with no listener, and the
# outgoing colour keeps answering until its own clients are done.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

COMPOSE_FILE="$ROOT/docker-compose.bluegreen.yml"
NGINX_DIR="$ROOT/deploy/bluegreen/nginx"
STATE_DIR="$ROOT/.deploy"
RUNTIME_DIR="$STATE_DIR/nginx"
ACTIVE_FILE="$STATE_DIR/active-colour"
PROXY=multivibe-proxy
PUBLIC_PORT=1455
DRAIN_TIMEOUT="${DRAIN_TIMEOUT:-960}"
READY_TIMEOUT="${READY_TIMEOUT:-180}"

log() { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*"; }
die() { log "ERROR: $*"; exit 1; }

inspect_colour_ip() {
  docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' \
    "multivibe-$1" 2>/dev/null | tr -d '\r\n'
}

# active.conf carries both the colour name (response header) and the address
# nginx proxies to. The address is inspected from the running target: nginx
# never resolves a container name through Docker's embedded DNS while serving.
write_active_conf() {
  local colour="$1" ip="$2" origin="$3"
  [ -n "$ip" ] || die "multivibe-$colour has no address on the multivibe network"
  printf '# %s\nset $mv_app multivibe-%s;\nset $mv_backend %s;\n' \
    "$origin" "$colour" "$ip" > "$RUNTIME_DIR/active.conf"
}

command -v docker >/dev/null || die "docker not found"

ref="${1:-}"
if [ -n "$ref" ] && [ "$ref" != "--no-git" ]; then
  log "updating the checkout to $ref"
  git fetch origin --quiet
  git merge --ff-only "$ref" || die "$ref cannot be fast-forwarded"
fi

docker inspect "$PROXY" >/dev/null 2>&1 \
  || die "$PROXY is not running — run deploy/bluegreen/migrate-once.sh first"

sha=$(git rev-parse --short HEAD)
full=$(git rev-parse HEAD)

mkdir -p "$STATE_DIR" "$RUNTIME_DIR"
active="$(cat "$ACTIVE_FILE" 2>/dev/null || echo "")"

# The proxy reads its configuration from .deploy/nginx, which survives a branch
# switch in the checkout. Seed every rollout so a configuration change committed
# with the code takes effect on the reload, and keep the colour that serves
# traffic right now: the seeding itself must never flip it.
for file in nginx.conf http.conf stream.conf; do
  cp "$NGINX_DIR/$file" "$RUNTIME_DIR/$file"
done
seed_colour="${active:-blue}"
seed_ip="$(inspect_colour_ip "$seed_colour" || true)"
[ -n "$seed_ip" ] || die "multivibe-$seed_colour is not running or has no address on the multivibe network — cannot seed the proxy backend"
write_active_conf "$seed_colour" "$seed_ip" "Seeded by deploy/bluegreen/deploy.sh."
case "$active" in
  blue)  next=green ;;
  green) next=blue  ;;
  *)     active=""; next=blue ;;
esac

if [ -n "$active" ] && [ "$(docker inspect -f '{{.State.Running}}' "multivibe-$next" 2>/dev/null || echo false)" = "true" ]; then
  die "multivibe-$next is still running (the previous drain has not finished) — wait for it to exit"
fi

# --- env -------------------------------------------------------------------
# APP_GIT_SHA / APP_BUILD_ID come from these build args, not from the checkout.
cp .env ".env.bak-$(date -u +%Y%m%d-%H%M%S)-bluegreen"
if grep -q '^GIT_SHA=' .env; then
  sed -i "s|^GIT_SHA=.*|GIT_SHA=$sha|" .env
else
  printf 'GIT_SHA=%s\n' "$sha" >> .env
fi
if grep -q '^BUILD_ID=' .env; then
  sed -i "s|^BUILD_ID=.*|BUILD_ID=$full|" .env
else
  printf 'BUILD_ID=%s\n' "$full" >> .env
fi
export GIT_SHA="$sha" BUILD_ID="$full"

# --- build -----------------------------------------------------------------
log "building $sha ($full)"
docker compose -f "$COMPOSE_FILE" --profile "$next" build "multivibe-$next"

# --- start the idle colour -------------------------------------------------
log "starting multivibe-$next"
docker compose -f "$COMPOSE_FILE" --profile "$next" up -d --no-deps --force-recreate "multivibe-$next"

colour_ip=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "multivibe-$next")
[ -n "$colour_ip" ] || die "multivibe-$next has no address on the multivibe network"

deadline=$(( $(date +%s) + READY_TIMEOUT ))
ready=0
body=""
while [ "$(date +%s)" -lt "$deadline" ]; do
  body=$(curl -fsS --max-time 3 "http://$colour_ip:$PUBLIC_PORT/health" 2>/dev/null || true)
  case "$body" in
    *"\"buildId\":\"$full\""*|*"\"buildId\": \"$full\""*) ready=1; break ;;
  esac
  if [ "$(docker inspect -f '{{.State.Running}}' "multivibe-$next" 2>/dev/null || echo false)" != "true" ]; then
    log "multivibe-$next exited while starting up:"
    docker logs --tail 40 "multivibe-$next" || true
    die "the new colour does not start"
  fi
  sleep 1
done
[ "$ready" = 1 ] || die "multivibe-$next did not serve /health with $full within ${READY_TIMEOUT}s"
log "multivibe-$next is healthy: $(printf '%s' "$body" | tr -d '\n')"

# --- switch ----------------------------------------------------------------
# Keep the drained document: a request that finishes on the outgoing colour
# after the freeze is accounted in memory only, and this copy is what an
# operator reconciles against (docs/zero-downtime-deploys.md).
mkdir -p "$ROOT/data/handover"
cp "$ROOT/data/accounts.json" \
   "$ROOT/data/handover/accounts-before-$(date -u +%Y%m%dT%H%M%SZ)-${active:-none}.json" 2>/dev/null || true

write_active_conf "$next" "$colour_ip" "Written by deploy/bluegreen/deploy.sh — the colour serving port 1455."
docker exec "$PROXY" nginx -t -q
docker exec "$PROXY" nginx -s reload

deadline=$(( $(date +%s) + 30 ))
switched=0
served_colour=""
while [ "$(date +%s)" -lt "$deadline" ]; do
  response=$(curl -sS -D - --max-time 3 "http://127.0.0.1:$PUBLIC_PORT/health" 2>/dev/null || true)
  served_colour=$(printf '%s' "$response" | tr -d '\r' | awk -F': ' 'tolower($1)=="x-multivibe-colour"{print $2}')
  case "$response" in
    *"\"buildId\":\"$full\""*|*"\"buildId\": \"$full\""*)
      # The build id alone is not proof when the idle colour was rebuilt from
      # the same commit; the colour header is what says which socket answered.
      if [ "$served_colour" = "multivibe-$next" ]; then
        switched=1
        break
      fi
      ;;
  esac
  sleep 1
done
[ "$switched" = 1 ] || die "the proxy still serves $(printf '%s' "$response" | tr -d '\n' | cut -c1-120) (colour=${served_colour:-unknown}) — the old colour was left in place"
log "traffic is on multivibe-$next ($full)"

# --- freeze and drain the outgoing colour ----------------------------------
if [ -n "$active" ] && docker inspect "multivibe-$active" >/dev/null 2>&1; then
  if docker exec "multivibe-$active" node -e '
      fetch("http://127.0.0.1:1456/admin/drain", {
        method: "POST",
        headers: { "x-admin-token": process.env.ADMIN_TOKEN || "" },
      })
        .then(async (response) => {
          const text = await response.text();
          console.log(response.status, text);
          process.exit(response.ok ? 0 : 1);
        })
        .catch((error) => { console.error(error.message); process.exit(1); });
    ' 2>&1 | sed 's/^/  drain: /'; then
    log "multivibe-$active store frozen: it no longer writes accounts.json"
  else
    log "WARNING: multivibe-$active has no /admin/drain (older image) — it keeps writing until it exits"
  fi
  log "stopping multivibe-$active, draining its accepted requests (max ${DRAIN_TIMEOUT}s)"
  nohup docker stop -t "$DRAIN_TIMEOUT" "multivibe-$active" \
    > "$STATE_DIR/drain-$active-$(date -u +%Y%m%dT%H%M%SZ).log" 2>&1 &
fi

printf '%s\n' "$next" > "$ACTIVE_FILE"
log "done: multivibe-$next serves $sha; the outgoing colour finishes its requests in the background"
