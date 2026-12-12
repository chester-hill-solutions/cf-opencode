#!/usr/bin/env bash
set -euo pipefail

# Cross-image archive/restore proof. Images must already be built and pinned by
# the caller; this script never rebuilds or retags them.
#   LEGACY_IMAGE=cf-opencode:smoke EVENTED_IMAGE=cf-opencode:evented-smoke \
#     scripts/smoke-evented-runtime.sh
# Set SOURCE_EVENTED=1 to verify persisted events across two evented builds.

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LEGACY_IMAGE="${LEGACY_IMAGE:?set LEGACY_IMAGE to the cached source image}"
EVENTED_IMAGE="${EVENTED_IMAGE:?set EVENTED_IMAGE to the new evented image}"
SOURCE_EVENTED="${SOURCE_EVENTED:-0}"
LEGACY_NAME=""
EVENTED_NAME=""
CONTROL_TOKEN="$(openssl rand -hex 32)"
OPENCODE_PASSWORD="$(openssl rand -hex 32)"

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "ok - $*"; }
need() { command -v "$1" >/dev/null 2>&1 || fail "missing host command: $1"; }
need curl
need docker
need jq
need bun
[[ "$SOURCE_EVENTED" == 0 || "$SOURCE_EVENTED" == 1 ]] || fail "SOURCE_EVENTED must be 0 or 1"
curl() { command curl --connect-timeout 5 --max-time 110 "$@"; }

LEGACY_ID="$(docker image inspect "$LEGACY_IMAGE" --format '{{.Id}}')" || fail "legacy image is unavailable"
EVENTED_ID="$(docker image inspect "$EVENTED_IMAGE" --format '{{.Id}}')" || fail "evented image is unavailable"
[[ "$LEGACY_ID" != "$EVENTED_ID" ]] || fail "legacy and evented image IDs must differ"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/cf-opencode-event-smoke.XXXXXX")"
cleanup() {
  [[ -n "$LEGACY_NAME" ]] && docker rm -f "$LEGACY_NAME" >/dev/null 2>&1 || true
  [[ -n "$EVENTED_NAME" ]] && docker rm -f "$EVENTED_NAME" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

run_container() {
  docker run --pull=never -d \
    -e "CONTROL_TOKEN=$CONTROL_TOKEN" -e "OPENCODE_PASSWORD=$OPENCODE_PASSWORD" \
    -e OPENCODE_DISABLE_MODELS_FETCH=true \
    -p 127.0.0.1::4001 "$1"
}

wait_health() {
  local base="$1"
  for _ in $(seq 1 300); do
    curl -fsS "$base/health" >/dev/null 2>&1 && return 0
    sleep 0.2
  done
  return 1
}

probe() {
  CONTROL_BASE_URL="$1" CONTROL_TOKEN="$CONTROL_TOKEN" PROBE_ROOT="$WORK" \
    bun --no-env-file --no-install "$ROOT/runtime/opencode/archive-probe.ts" "$2"
}

LEGACY_NAME="$(run_container "$LEGACY_ID")"
legacy_control="http://$(docker port "$LEGACY_NAME" 4001/tcp)"
wait_health "$legacy_control" || fail "legacy fixture did not become healthy"
curl -fsS -H "authorization: Bearer $CONTROL_TOKEN" -X POST "$legacy_control/configure" \
  -H 'content-type: application/json' -d '{}' >/dev/null
curl -fsS -H "authorization: Bearer $CONTROL_TOKEN" -X POST "$legacy_control/start" >/dev/null
probe "$legacy_control" create
if [[ "$SOURCE_EVENTED" == 1 ]]; then
  probe "$legacy_control" create-events
  # The state archive includes the registry. Pair it with the native
  # workspace it identifies so /start cannot create a replacement.
  docker exec --user 1001 "$LEGACY_NAME" sh -c 'printf "saved" > /workspace/archive-marker'
  source_id="$(docker exec "$LEGACY_NAME" jq -er .workspace_id /var/lib/aboiteau/state/stow/identity.json)"
  [[ -n "$source_id" ]] || fail "missing source identity"
  curl -fsS -H "authorization: Bearer $CONTROL_TOKEN" \
    "$legacy_control/checkpoint?part=workspace" -o "$WORK/legacy-workspace.tar.gz"
  [[ -s "$WORK/legacy-workspace.tar.gz" ]] || fail "source workspace archive is empty"
fi
curl -fsS -H "authorization: Bearer $CONTROL_TOKEN" \
  "$legacy_control/checkpoint?part=state" -o "$WORK/legacy-state.tar.gz"
[[ -s "$WORK/legacy-state.tar.gz" ]] || fail "legacy state archive is empty"
docker stop --time 10 "$LEGACY_NAME" >/dev/null
ok "source image $LEGACY_ID stopped after archiving its default database, session and synthetic credential"

EVENTED_NAME="$(run_container "$EVENTED_ID")"
evented_control="http://$(docker port "$EVENTED_NAME" 4001/tcp)"
wait_health "$evented_control" || fail "evented image did not become healthy"
if [[ "$SOURCE_EVENTED" == 1 ]]; then
  curl -fsS -H "authorization: Bearer $CONTROL_TOKEN" -X POST --data-binary "@$WORK/legacy-workspace.tar.gz" \
    "$evented_control/restore?part=workspace" >/dev/null
fi
curl -fsS -H "authorization: Bearer $CONTROL_TOKEN" -X POST --data-binary "@$WORK/legacy-state.tar.gz" \
  "$evented_control/restore?part=state" >/dev/null
curl -fsS -H "authorization: Bearer $CONTROL_TOKEN" -X POST "$evented_control/configure" \
  -H 'content-type: application/json' -d '{}' >/dev/null
start_json="$(curl -fsS -H "authorization: Bearer $CONTROL_TOKEN" -X POST "$evented_control/start")"
echo "$start_json" | jq -e '.eventPersistence == true' >/dev/null || fail "evented /start did not prove persistent events"
docker exec "$EVENTED_NAME" test -f /var/lib/aboiteau/state/data/opencode/opencode.db \
  || fail "evented image did not use the stock default database path"
probe "$evented_control" verify-fixture
if [[ "$SOURCE_EVENTED" == 1 ]]; then
  [[ "$(docker exec "$EVENTED_NAME" jq -er .workspace_id /var/lib/aboiteau/state/stow/identity.json)" == "$source_id" ]] \
    || fail "workspace identity changed during restore"
  [[ "$(docker exec --user 1001 "$EVENTED_NAME" cat /workspace/archive-marker)" == saved ]] \
    || fail "agent could not read restored workspace marker"
  probe "$evented_control" verify-events
fi
ok "destination image $EVENTED_ID restored the source fixture"

probe "$evented_control" create-events
curl -fsS -H "authorization: Bearer $CONTROL_TOKEN" \
  "$evented_control/checkpoint?part=state" -o "$WORK/evented-state.tar.gz"
[[ -s "$WORK/evented-state.tar.gz" ]] || fail "evented state archive is empty"
curl -fsS -H "authorization: Bearer $CONTROL_TOKEN" -X POST --data-binary "@$WORK/evented-state.tar.gz" \
  "$evented_control/restore?part=state" >/dev/null
start_json="$(curl -fsS -H "authorization: Bearer $CONTROL_TOKEN" -X POST "$evented_control/start")"
echo "$start_json" | jq -e '.eventPersistence == true' >/dev/null || fail "restarted evented /start lost its persistence proof"
probe "$evented_control" verify-fixture
probe "$evented_control" verify-events
ok "event rows survived checkpoint, restore and restart"
