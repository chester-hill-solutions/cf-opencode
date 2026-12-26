#!/usr/bin/env bash
# Offline G0 drill. SIGKILL one disposable container during a synthetic
# provider request, then restore only the last completed checkpoint.
set -euo pipefail
umask 077
image="${1:?pass a full local Docker image ID}"
[[ "$image" =~ ^sha256:[0-9a-f]{64}$ ]] || exit 2
[[ "$(docker image inspect "$image" --format '{{.Id}}')" == "$image" ]]
work="$(mktemp -d "${TMPDIR:-/tmp}/turn-loss.XXXXXX")"
token="$(openssl rand -hex 32)"
broker="prx_$(openssl rand -hex 32)"
container=""
cleanup() {
  if [[ -n "$container" ]]; then docker rm -f "$container" >/dev/null; fi
  rm -rf "$work"
}
trap cleanup EXIT
control() {
  docker exec -i "$container" curl -fsS --max-time 90 \
    -H "authorization: Bearer $token" "http://127.0.0.1:4001$1" "${@:2}"
}
post() {
  control "$1" -H 'content-type: application/json' -d "$2" </dev/null
}
provider() {
  docker exec "$container" curl -fsS --max-time 2 http://127.0.0.1/receipt
}
launch() {
  container="$(docker run --pull=never --network none --add-host provider.aboiteau:127.0.0.1 -d \
    -e "CONTROL_TOKEN=$token" -e "OPENCODE_PASSWORD=$(openssl rand -hex 32)" \
    -e OPENCODE_DISABLE_MODELS_FETCH=true "$image")"
  # The broker records only a count. Leave the request in flight with
  # no response, no usage proof and no path to an external provider.
  docker exec -d -e "EXPECTED=$broker" "$container" bun --no-env-file -e '
    let calls = 0, attempts = 0
    Bun.serve({hostname: "127.0.0.1", port: 80, idleTimeout: 90, async fetch(req) {
      const path = new URL(req.url).pathname
      if (path === "/receipt") return Response.json([attempts, calls])
      attempts++
      if (path !== "/v1/chat/completions" || req.method !== "POST" ||
          req.headers.get("authorization") !== "Bearer " + process.env.EXPECTED)
        return new Response(null, { status: 403 })
      const body = await req.json()
      if (body.model !== "gpt-6-luna" || !JSON.stringify(body.messages).includes("stage-one-loss"))
        return new Response(null, { status: 400 })
      calls++
      return new Promise(() => {})
    }})'
  for _ in {1..100}; do
    if control /health </dev/null >/dev/null 2>&1 && [[ "$(provider 2>/dev/null)" == "[0,0]" ]]; then return; fi
    sleep 0.2
  done
  echo "Offline fixture unavailable" >&2
  exit 1
}
start() {
  post /configure "{\"model\":\"aboiteau-proxy/gpt-6-luna\",\"brokerToken\":\"$broker\"}" | jq -e '.broker == "v1"' >/dev/null
  post /start '{}' | jq -e '.eventPersistence and .accountingPolicy == "foreground-usage-v1"' >/dev/null
}
marker() {
  docker exec --user 1001 "$container" cat /workspace/turn-marker
}
identity() {
  docker exec "$container" jq -er .workspace_id /var/lib/aboiteau/state/stow/identity.json
}

launch
start
session="$(post /opencode/api/session '{"title":"Loss fixture","location":{"directory":"/workspace"}}' | jq -er '.data.id')"
[[ "$session" == ses_* ]]
base="/opencode/api/session/$session"
post "$base/model" '{"model":{"providerID":"aboiteau-proxy","id":"gpt-6-luna"}}'
control "$base/context" </dev/null | jq -ce '.data | map({id,type})' >"$work/prefix"
jq -e 'length == 1 and .[0].type == "model-switched"' "$work/prefix" >/dev/null
workspace="$(identity)"
docker exec --user 1001 "$container" sh -c 'echo committed > /workspace/turn-marker'
for part in workspace state; do
  control "/checkpoint?part=$part" </dev/null >"$work/$part"
  test -s "$work/$part"
done
echo "Checkpoint saved on $image"
post "$base/prompt" '{"id":"msg_stage_one_loss","text":"stage-one-loss","delivery":"queue"}' >/dev/null
for _ in {1..100}; do
  if [[ "$(provider)" == "[1,1]" ]]; then break; fi
  sleep 0.2
done
[[ "$(provider)" == "[1,1]" ]] || { echo "Expected one in-flight request" >&2; exit 1; }
control "$base/context" </dev/null | jq -e 'any(.. | objects; .id == "msg_stage_one_loss")' >/dev/null
docker exec --user 1001 "$container" sh -c 'echo uncommitted > /workspace/turn-marker'
[[ "$(marker)" == uncommitted && "$(provider)" == "[1,1]" ]]
docker kill --signal KILL "$container" >/dev/null
[[ "$(docker wait "$container")" == 137 ]]
docker rm "$container" >/dev/null
container=""
echo "Observed one unfinished provider request and killed its sandbox"

launch
for part in workspace state; do
  control "/restore?part=$part" --data-binary @- <"$work/$part" >/dev/null
done
start
[[ "$(identity)" == "$workspace" && "$(marker)" == committed ]]
control "$base" </dev/null | jq -e --arg id "$session" '.data.id == $id' >/dev/null
control "$base/context" </dev/null | jq -ce '.data | map({id,type})' | cmp "$work/prefix" -
[[ "$(provider)" == "[0,0]" ]]
echo "Restored the original workspace and session with the prior marker and no in-flight message. No provider call observed through restore."
