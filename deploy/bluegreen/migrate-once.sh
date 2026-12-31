#!/bin/bash
# One-time migration from the single-container instance to the blue-green pair.
#
#   deploy/bluegreen/migrate-once.sh
#
# Steps: build and start `multivibe-blue` on the internal network, stop the
# single `multivibe` container (the only moment this instance is briefly
# unreachable, a few seconds), start the proxy on 1455/1457, verify. Everything
# after this script is zero-downtime through deploy/bluegreen/deploy.sh.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

COMPOSE_FILE="$ROOT/docker-compose.bluegreen.yml"
STATE_DIR="$ROOT/.deploy"
RUNTIME_DIR="$STATE_DIR/nginx"
ACTIVE_FILE="$STATE_DIR/active-colour"
LEGACY=multivibe
PROXY=multivibe-proxy
PUBLIC_PORT=1455
READY_TIMEOUT="${READY_TIMEOUT:-240}"

log() { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*"; }
die() { log "ERROR: $*"; exit 1; }

if docker inspect "$PROXY" >/dev/null 2>&1; then
  die "$PROXY already exists — this host has already been migrated"
fi
[ -f .env ] || die ".env is missing"

sha=$(git rev-parse --short HEAD)
full=$(git rev-parse HEAD)
cp .env ".env.bak-$(date -u +%Y%m%d-%H%M%S)-bluegreen"
grep -q '^GIT_SHA=' .env && sed -i "s|^GIT_SHA=.*|GIT_SHA=$sha|" .env || printf 'GIT_SHA=%s\n' "$sha" >> .env
grep -q '^BUILD_ID=' .env && sed -i "s|^BUILD_ID=.*|BUILD_ID=$full|" .env || printf 'BUILD_ID=%s\n' "$full" >> .env
export GIT_SHA="$sha" BUILD_ID="$full"

log "building $sha ($full)"
docker compose -f "$COMPOSE_FILE" --profile blue build multivibe-blue

log "starting multivibe-blue (nothing served yet: the proxy does not exist)"
docker compose -f "$COMPOSE_FILE" --profile blue up -d --no-deps multivibe-blue

colour_ip=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' multivibe-blue)
[ -n "$colour_ip" ] || die "multivibe-blue has no address on the multivibe network"

deadline=$(( $(date +%s) + READY_TIMEOUT ))
ready=0
while [ "$(date +%s)" -lt "$deadline" ]; do
  body=$(curl -fsS --max-time 3 "http://$colour_ip:$PUBLIC_PORT/health" 2>/dev/null || true)
  case "$body" in
    *"\"buildId\":\"$full\""*|*"\"buildId\": \"$full\""*) ready=1; break ;;
  esac
  sleep 1
done
[ "$ready" = 1 ] || die "multivibe-blue did not serve /health with $full within ${READY_TIMEOUT}s"
log "multivibe-blue is healthy: $(printf '%s' "$body" | tr -d '\n')"

if docker inspect "$LEGACY" >/dev/null 2>&1; then
  log "stopping the single-container instance (in-flight requests get up to 30s to finish)"
  docker stop -t 30 "$LEGACY" || true
fi

mkdir -p "$STATE_DIR" "$RUNTIME_DIR"
cp "$ROOT"/deploy/bluegreen/nginx/*.conf "$RUNTIME_DIR/"
printf 'blue\n' > "$ACTIVE_FILE"
printf '# Seeded by deploy/bluegreen/migrate-once.sh.\nset $mv_app multivibe-blue;\nset $mv_backend %s;\n' \
  "$colour_ip" > "$RUNTIME_DIR/active.conf"
log "starting $PROXY on 1455/1457"
docker compose -f "$COMPOSE_FILE" up -d --no-deps "$PROXY"

deadline=$(( $(date +%s) + 60 ))
served=0
while [ "$(date +%s)" -lt "$deadline" ]; do
  body=$(curl -fsS --max-time 3 "http://127.0.0.1:$PUBLIC_PORT/health" 2>/dev/null || true)
  case "$body" in
    *"\"buildId\":\"$full\""*|*"\"buildId\": \"$full\""*) served=1; break ;;
  esac
  sleep 1
done
[ "$served" = 1 ] || die "the proxy does not reach multivibe-blue — check 'docker logs $PROXY'"
log "port $PUBLIC_PORT now serves $sha through $PROXY"
log "done: from now on use deploy/bluegreen/deploy.sh (the single-container service is retired)"
