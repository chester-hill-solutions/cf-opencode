import { expect, test } from "bun:test"
import { agentProvidersBackend as p } from "../src/blood/api-agent-providers"
import { opencodeDeviceBackend as d } from "../src/blood/api-opencode-device"
import { callDecodedJson, callFlag } from "../src/blood/stored-json"
import { callJson, wasm } from "../src/blood/runtime"

function entry(s: string) {
  return { id: "first", integrationID: "opencode", label: "account", value: {
    refresh: `${s}+&%/?\n"\\\u000b`, type: "oauth", methodID: "device",
    metadata: { server: "https://opencode.ai/console", orgID: "org", access: "ordinary", refresh: "0", key: "1" },
    access: s, expires: 120,
  } }
}

const data = [{
  id: "opencode", name: "OpenCode", methods: [{ type: "oauth", id: "device", label: "Account" }],
  connections: [{ type: "credential", id: "first", status: { status: "needs_auth" } }],
}]
const commit = { id: "opencode", label: "account", type: "oauth" } as const
const timing = { now: 100, refreshMargin: 20 }
const apply = { now: 100, lifetime: 5, orgIDPresent: true, orgID: "org", access: "new", refresh: "next" }

const calls = {
  flag: (s: string) => d.opencodeDeviceIsCredential({ entry: entry(s) }),
  result: (s: string) => d.opencodeDeviceCredentialResult({ entry: entry(s) }),
  renew: (s: string) => d.opencodeDeviceRenewPlan({ snapshot: { credentials: [entry(s)] }, ...timing }),
  token: (s: string) => d.opencodeDeviceToken({ value: { access_token: s, refresh_token: s, expires_in: 1 } }),
  invalid: (s: string) => d.opencodeDeviceToken({ value: { access_token: s, refresh_token: "" } }),
  apply: (s: string) => d.opencodeDeviceApply({ ...apply, current: entry(s), access: s, refresh: s, orgID: s }),
  commit: (s: string) => p.agentProvidersCommitPlan({ ...commit, entries: [entry(s)] }),
  key: (s: string) => p.agentProvidersCommitPlan({
    ...commit, type: "key", entries: [{ ...entry("other"), value: { type: "key", key: s } }],
  }),
  catalogue: (s: string) => p.agentProvidersProjectCatalogue({ data, credentials: [entry(s)] }),
}

for (const [name, invoke] of Object.entries(calls)) {
  test(`${name} keeps synthetic secrets out of reusable Wasm memory`, () => {
    const marker = `synthetic-${name}-${crypto.randomUUID()}`
    const retained = () => Buffer.from(wasm.memory.buffer).includes(marker)
    expect(retained()).toBe(false)
    invoke(marker)
    expect(retained()).toBe(false)
  })
}

function outcome(run: () => unknown) {
  try {
    return JSON.stringify(run())
  } catch (error) {
    return String(error)
  }
}

test("device and provider projections match raw ABI order and refusals", () => {
  const first = entry("\ufeff🚀\ud800\\ud800")
  const second = { ...entry("later"), id: "second" }
  for (const value of [first.value, null, {}, ...[undefined, "", false, 0, null, true, {}, ["x"]].flatMap(item =>
    ["access", "refresh", "expires"].map(key => ({ ...first.value, [key]: item }))),
    ...[121, "121", [121], 120.5, NaN].map(expires => ({ ...first.value, expires }))]) {
    const current = { ...first, value }
    const check = { entry: current }
    const entries = [null, current, second]
    const renew = { ...timing, snapshot: { credentials: entries } }
    const save = { ...commit, entries }
    const update = { ...apply, current, access: first.value.access, refresh: first.value.refresh }
    expect(d.opencodeDeviceIsCredential(check)).toBe(callFlag(check, wasm.opencode_device_is_credential))
    expect(d.opencodeDeviceCredentialResult(check)).toStrictEqual(callDecodedJson(check, wasm.opencode_device_credential_result))
    expect(outcome(() => d.opencodeDeviceRenewPlan(renew))).toBe(outcome(() => callJson(renew, wasm.opencode_device_renew_plan)))
    expect(outcome(() => d.opencodeDeviceApply(update))).toBe(outcome(() => callJson(update, wasm.opencode_device_apply)))
    expect(outcome(() => p.agentProvidersCommitPlan(save))).toBe(outcome(() => callJson(save, wasm.agent_providers_commit_plan)))
  }
  for (const credentials of [null, [], [first, second], [second, first], [null, { integrationID: "opencode" }, first]]) {
    const catalogue = { data, credentials }
    expect(outcome(() => p.agentProvidersProjectCatalogue(catalogue))).toBe(outcome(() => callJson(catalogue, wasm.agent_providers_project_catalogue)))
  }
  for (const org_id of [null, "", 0, false, {}, "org", "\udfff"]) {
    const input = { value: { access_token: first.value.access, refresh_token: first.value.refresh, expires_in: 42, org_id } }
    expect(outcome(() => d.opencodeDeviceToken(input))).toBe(outcome(() => callJson(input, wasm.opencode_device_token)))
  }
})

test("organization equality, token refusals and API key metadata match raw ABI", () => {
  const current = entry("before")
  const key = { ...current, value: { type: "key", key: "\ud800+%&", metadata: current.value.metadata } }
  for (const entries of [null, [], [current, key, key]]) {
    const save = { ...commit, type: "key", entries } as const
    expect(outcome(() => p.agentProvidersCommitPlan(save))).toBe(outcome(() => callJson(save, wasm.agent_providers_commit_plan)))
  }
  for (const orgID of [undefined, null, true, 0, "org", "\ud800", [], {}]) {
    const metadata = { ...current.value.metadata, orgID }
    for (const expected of [current, { value: { metadata } }, { other: "first" }]) {
      for (const orgIDPresent of [true, false]) {
        const update = { ...apply, current: expected, orgID, orgIDPresent }
        expect(outcome(() => d.opencodeDeviceApply(update))).toBe(outcome(() => callJson(update, wasm.opencode_device_apply)))
      }
    }
    for (const expires_in of [0, 1.5, 31536001, 1]) {
      const input = { value: { access_token: orgID, refresh_token: "next", expires_in } }
      expect(outcome(() => d.opencodeDeviceToken(input))).toBe(outcome(() => callJson(input, wasm.opencode_device_token)))
    }
  }
})
