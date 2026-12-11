#!/bin/bash
# What is actually serving port 1455, and on which colour.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ACTIVE_FILE="$ROOT/.deploy/active-colour"
PUBLIC_PORT=1455

printf 'health      : %s\n' "$(curl -sS --max-time 3 "http://127.0.0.1:$PUBLIC_PORT/health" || echo unreachable)"
printf 'colour hdr  : %s\n' "$(curl -sSI --max-time 3 "http://127.0.0.1:$PUBLIC_PORT/" | tr -d '\r' | awk -F': ' 'tolower($1)=="x-multivibe-colour"{print $2}')"
printf 'dashboard   : HTTP %s\n' "$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:$PUBLIC_PORT/" || echo 000)"
printf 'deploy state: %s\n' "$(cat "$ACTIVE_FILE" 2>/dev/null || echo 'not initialised')"
echo 'containers  :'
docker ps -a --filter name=multivibe --format '  {{.Names}}\t{{.Status}}\t{{.Image}}'
