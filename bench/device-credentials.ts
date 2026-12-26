// Synthetic only: raw ABI baselines deliberately pass their inputs through Wasm.
import { agentProvidersBackend as providers } from "../src/blood/api-agent-providers"
import { opencodeDeviceBackend as device } from "../src/blood/api-opencode-device"
import { callJson, wasm } from "../src/blood/runtime"

function measure(run: () => unknown) {
  for (let i = 0; i < 100; i++) run()
  const samples = Array.from({ length: 5 }, () => {
    const start = performance.now()
    for (let i = 0; i < 500; i++) run()
    return (performance.now() - start) * 2
  })
  return samples.sort((a, b) => a - b)[2].toFixed(2)
}

for (const size of [64, 4096]) {
  const access = "a".repeat(size)
  const refresh = "r".repeat(size)
  const current = { integrationID: "opencode", label: "account", value: {
    type: "oauth", methodID: "device", metadata: { server: "https://opencode.ai/console" },
    access, refresh, expires: 1,
  } }
  const renew = { snapshot: { credentials: [current] }, now: 10, refreshMargin: 20 }
  const commit = { entries: [current], id: "opencode", label: "account", type: "oauth" } as const
  const apply = { current, access, refresh, now: 10, lifetime: 60, orgID: null, orgIDPresent: false }
  const token = { value: { access_token: access, refresh_token: refresh, expires_in: 60 } }
  const catalogue = { credentials: [current], data: [{ id: "opencode", connections: [], methods: [{ type: "oauth", id: "device" }] }] }
  const cases = {
    renew: [() => callJson(renew, wasm.opencode_device_renew_plan), () => device.opencodeDeviceRenewPlan(renew)],
    apply: [() => callJson(apply, wasm.opencode_device_apply), () => device.opencodeDeviceApply(apply)],
    token: [() => callJson(token, wasm.opencode_device_token), () => device.opencodeDeviceToken(token)],
    commit: [() => callJson(commit, wasm.agent_providers_commit_plan), () => providers.agentProvidersCommitPlan(commit)],
    catalogue: [() => callJson(catalogue, wasm.agent_providers_project_catalogue), () => providers.agentProvidersProjectCatalogue(catalogue)],
  }
  for (const [name, [raw, projected]] of Object.entries(cases)) {
    console.log(`${size} ${name} raw ${measure(raw)} projected ${measure(projected)} µs/call`)
  }
}
