#!/usr/bin/env bash
# A disposable native guest and broker share loopback only. Never publish ports
# or mount a host directory. The broker generates its synthetic marker in memory.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
work="$(mktemp -d)"
guest=""
broker=""
cleanup() {
  local failed=0
  if [[ -n "$broker" ]]; then docker rm -f "$broker" >/dev/null || failed=1; fi
  if [[ -n "$guest" ]]; then docker rm -f "$guest" >/dev/null || failed=1; fi
  rm -rf "$work"
  if [[ "$failed" != 0 ]]; then echo "Container cleanup failed" >&2; exit 1; fi
}
trap cleanup EXIT
image="$(docker image inspect --format '{{.Id}}' "${AGENT_IMAGE:-cf-opencode:smoke}")"
[[ "$image" =~ ^sha256:[a-f0-9]{64}$ ]]
echo "Native broker boundary on $image"
bun --no-env-file scripts/provider-egress-qualification/build-probe.ts
# The broker receives a single file, including the Blood backend.
bun --no-env-file --no-install -e '
  import { inlineWasmAssets } from "./scripts/lib/inline-wasm"
  const built = await Bun.build({
    entrypoints: ["scripts/provider-egress-qualification/docker-host.ts"],
    target: "bun",
  })
  if (!built.success) throw new AggregateError(built.logs, "Native broker bundle failed")
  const { source } = await inlineWasmAssets(built.outputs)
  await Bun.write(process.argv[1], source)
' "$work/host.js"
CONTROL_TOKEN="$(openssl rand -hex 32)"
export CONTROL_TOKEN
guest="$(docker run --pull=never -d --network none --add-host provider.aboiteau:127.0.0.1 --env CONTROL_TOKEN "$image")"
[[ "$(docker inspect --format '{{.HostConfig.NetworkMode}}' "$guest")" == none ]]
broker="$(docker create --pull=never --network "container:$guest" --env CONTROL_TOKEN --entrypoint bun "$image" --no-env-file --no-install /tmp/host.js)"
unset CONTROL_TOKEN
docker cp "$work/host.js" "$broker:/tmp/host.js"
docker cp .wrangler/provider-egress-preflight/probe.js "$guest:/tmp/provider-probe.js"
docker exec "$guest" chmod 0444 /tmp/provider-probe.js
# Retry only the idempotent readiness check, never /configure or /start.
docker exec --user 1001:1001 "$guest" env -u CONTROL_TOKEN bun --no-env-file --no-install -e '
  const until = Date.now() + 15_000
  while (Date.now() < until) {
    const response = await fetch("http://127.0.0.1:4001/health", { redirect: "error", signal: AbortSignal.timeout(1000) }).catch(() => null)
    if (response?.ok && (await response.json()).ok === true) process.exit(0)
    await Bun.sleep(200)
  }
  process.exit(1)
'
# Check the installed guest tree before creating a session.
docker exec --user 1001:1001 "$guest" env -u CONTROL_TOKEN bun --no-env-file --no-install -e '
  for (const name of ["client", "sdk", "server", "schema", "plugin", "util", "effect"]) {
    const pkg = name === "effect" ? name : "@opencode/" + name
    const manifest = await Bun.file("/app/runtime/opencode/node_modules/" + pkg + "/package.json").json()
    if (manifest.name !== pkg || manifest.version !== (name === "effect" ? "4.1.0" : "2.6.4")) process.exit(1)
    console.log("Native guest", pkg, manifest.version)
  }
'
docker start "$broker" >/dev/null
for ((i=0; i<100; i++)); do
  if docker exec "$broker" test -e /tmp/ready 2>/dev/null; then break; fi
  if [[ "$(docker inspect --format '{{.State.Running}}' "$broker")" != true ]]; then
    docker logs "$broker" 2>&1 | grep -E '^Native broker boundary failed during (boot|configure|start|stream|probe|checkpoint)$' >&2 || true
    exit 1
  fi
  sleep 1
done
docker exec "$broker" test -e /tmp/ready
probe=0
docker exec --user 1001:1001 --workdir /workspace "$guest" env -u CONTROL_TOKEN bun --no-env-file --no-install -e '
  const config = await Bun.file("/var/lib/aboiteau/state/config/opencode/opencode.json").json()
  for (const path of ["/status", "/opencode/api/config", "/integrations", "/state-checkpoint"]) {
    const response = await fetch("http://127.0.0.1:4001" + path, {
      headers: { authorization: "Bearer " + config.providers["aboiteau-proxy"].settings.apiKey },
      redirect: "error", signal: AbortSignal.timeout(3000),
    })
    if (response.status !== 401) process.exit(1)
  }
  process.env.PROVIDER_PROXY_TOKEN = config.providers["aboiteau-proxy"].settings.apiKey
  process.env.PROVIDER_PROXY_MODEL = config.model.split("/")[1]
  await import("/tmp/provider-probe.js")
' >"$work/result.json" || probe=$?
bun --no-env-file -e '
  import { providerQualificationEvidence, providerQualificationPassed } from "./scripts/provider-egress-qualification/result"
  const result = await Bun.file(process.argv[1]).json().catch(() => null)
  if (!providerQualificationEvidence(result)) process.exit(1)
  console.log(JSON.stringify(result))
  if (!providerQualificationPassed(result)) process.exit(1)
' "$work/result.json"
[[ "$probe" == 0 ]]
# The fourth authenticated call deliberately fails inside the trusted broker.
docker exec --user 1001:1001 --workdir /workspace "$guest" env -u CONTROL_TOKEN bun --no-env-file --no-install -e '
  const config = await Bun.file("/var/lib/aboiteau/state/config/opencode/opencode.json").json()
  const token = config.providers["aboiteau-proxy"].settings.apiKey
  const response = await fetch("http://provider.aboiteau/v1/chat/completions", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ model: config.model.split("/")[1], stream: false, messages: [] }),
  })
  if (response.status !== 503 || await response.text() !== JSON.stringify({ error: "provider unavailable" })) process.exit(1)
'
docker exec "$broker" touch /tmp/probed
code="$(docker wait "$broker")"
[[ "$code" == 0 ]]
docker logs "$broker" | grep -Fx "Native replay msg_fixture463image: 4->11, one acceptance, identical cold suffix, execution.succeeded"
docker logs "$broker" | grep -Fx "Controller v1, one native completion, three synthetic replies, redacted outage and account archive passed"
