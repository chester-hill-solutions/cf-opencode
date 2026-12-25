import { expect, test } from "bun:test"
import { sha256Hex } from "../src/control-auth"

// The store uses Worker globals outside Bun's test type environment.
const { slackPolicyStore } = await import("../src/slack-policy-store" as string) as {
  slackPolicyStore(target: object, id: string, change: object): Promise<Response>
}

const scope = { agentID: "agent", tenantID: "t", teamID: "T1", created: 1, tenantCreated: 2 }
const channels = ["C1", "D1", "G2"].map((id, created) => ({ id, created, teamID: "T1" }))
const policy = { userIDs: ["W1"], mode: "selected", allowDMs: true, channelIDs: ["D1", "C1"] }
const state = { policy, scope, channels: channels.slice(0, 2), revision: "saved" }

function fixture(saved?: unknown) {
  const calls: string[] = []
  const storage = {
    get(key: string) { calls.push(key); return saved },
    put(key: string, value: unknown) { calls.push(`put ${key}`); saved = value },
  }
  const db = {
    prepare() {
      return { bind: () => ({
        first() { calls.push("scope"); return scope },
        all() { calls.push("bindings"); return { results: channels } },
      }) }
    },
  }
  const env = { SLACK_TEAM_ID: " T1 ", SLACK_ALLOWED_USERS: "", SLACK_ALLOWED_CHANNELS: "D1, C1" }
  const target = { db, storage, tenantID: "t", env }
  return {
    calls, stored: () => saved,
    internal: (id = "agent") => slackPolicyStore(target, id, { internal: true }),
    browser: (value?: unknown) => slackPolicyStore(target, "agent", { role: "admin", value }),
  }
}

test("internal absence skips D1; a configured malformed policy fails closed before scope comparison", async () => {
  const f = fixture()
  expect((await f.internal("bad/id")).status).toBe(403)
  expect(f.calls).toEqual([])
  expect(await (await f.internal()).text()).toBe('{"policy":null}')
  expect(f.calls).toEqual(["slack-policy:agent"])
  for (const bad of [null, undefined, { ...policy, extra: undefined }, { ...policy, userIDs: ["U1\n"] }]) {
    const malformed = fixture({ ...state, scope: {}, policy: bad })
    expect((await malformed.internal()).status).toBe(403)
    expect(malformed.calls).toEqual(["slack-policy:agent", "scope", "bindings"])
  }
})

test("scope order and each binding generation matter independently", async () => {
  const stale = fixture({ ...state, scope: { tenantID: "t", ...Object.fromEntries(Object.entries(scope)) } })
  expect((await stale.internal()).status).toBe(409)
  const f = fixture({ ...state, channels: [channels[0], { ...channels[1], created: 9 }, { ...channels[2], teamID: "T2" }] })
  expect(await (await f.internal()).text()).toBe(JSON.stringify({
    teamID: "T1", bindings: ["C1", "D1", "G2"],
    policy: { mode: "selected", userIDs: ["W1"], channelIDs: ["C1"], allowDMs: false },
  }))
})

test("operator hash and read, write and persisted field ordering", async () => {
  const f = fixture()
  const operator = {
    teamID: "T1", teamAllowed: true, userLimit: true,
    channels: channels.map(({ id }) => ({ id, dm: id === "D1", allowed: id !== "G2" })),
  }
  const hash = (revision?: string) => sha256Hex(JSON.stringify([scope, channels, revision, operator]))
  const expectedRevision = await hash()
  expect(await (await f.browser()).text()).toBe(JSON.stringify({
    ...operator, role: "admin", revision: expectedRevision, configured: false,
    policy: { mode: "members", userIDs: [], channelIDs: ["C1", "D1", "G2"], allowDMs: true },
  }))
  const response = await f.browser({ expectedRevision, policy })
  const revision = (f.stored() as typeof state).revision
  const ordered = { mode: "selected", channelIDs: ["D1", "C1"], userIDs: ["W1"], allowDMs: true }
  expect(JSON.stringify(f.stored())).toBe(JSON.stringify({ policy: ordered, scope, channels: state.channels, revision }))
  expect(await response.text()).toBe(JSON.stringify({
    ...operator, role: "admin", revision: await hash(revision), configured: true, policy: ordered,
  }))
  expect((await f.browser({ expectedRevision, policy })).status).toBe(409)
})

test("null is a write; invalid updates precede stale revision checks and never persist", async () => {
  const f = fixture(state)
  const expectedRevision = "old"
  const nested = JSON.parse("[".repeat(300) + "0" + "]".repeat(300))
  for (const value of [null, nested, { expectedRevision, policy, extra: undefined }, ...[
    { userIDs: ["U1", "U1"] }, { userIDs: Array.from({ length: 101 }, (_, i) => `U${i}`) },
    { channelIDs: ["D1", "D1"] }, { channelIDs: ["D2"] }, { allowDMs: false }, { mode: "disabled" },
  ].map(fields => ({ expectedRevision, policy: { ...policy, ...fields } }))]) {
    expect((await f.browser(value)).status).toBe(400)
  }
  expect(f.calls.some(call => call.startsWith("put"))).toBe(false)
})
