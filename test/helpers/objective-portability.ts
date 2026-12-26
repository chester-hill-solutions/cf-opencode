import { runInDurableObject } from "cloudflare:test"
import { expect, it, vi } from "vitest"
import { AGENT_PREFERENCES_PATH, type AgentPreferences } from "../../src/agent-preferences"
import { providerAccountKey } from "../../src/agent-provider-store"
import { ensureSessionBinding, revokeAuthBinding } from "../../src/auth-session"
import type { Env } from "../../src/env"
import type { ObjectiveDecisionPacket } from "../../src/objective-acceptance"
import { assessObjectiveEvidence } from "../../src/objective-evidence"
import type { ObjectiveRecord, ObjectiveWrite } from "../../src/objective-record"
import { conversationKey, type AgentRef } from "../../src/tenancy"
import { agentSettingsName } from "../../src/vault"
import { ProviderFixture } from "./agent-providers"
import { browser } from "./agent-switch"

type Login = Parameters<typeof browser>[1]
type Plan = ObjectiveRecord & { decision: ObjectiveDecisionPacket }
type Session = Awaited<ReturnType<typeof open>>
const integrations = "/api/agent/integrations"
const source = "opencode/deepseek-v4-pro"
const replacement = "novel/v2/model#high"

async function open(env: Env, actor: Login, path: string) {
  const client = browser(env, actor)
  const view = await client.read()
  const call = (url: string, value?: object, method?: string) => client.call(view, url, value, method)
  async function ok(url: string, body?: object, method?: string) {
    const response = await call(url, body, method)
    expect(response.status, url).toBe(200)
    return response
  }
  const read = async () => (await ok(path)).json<Plan>()
  const model = async () => (await ok(AGENT_PREFERENCES_PATH)).json<AgentPreferences>()
  async function choose(value: string, expected = 200) {
    const { workspaceRepo, workspaceBranch, pollSeconds, streaming, version } = await model()
    const result = await call(AGENT_PREFERENCES_PATH, {
      workspaceRepo, workspaceBranch, pollSeconds, streaming, model: value, expectedVersion: version,
    }, "PUT")
    expect(result.status).toBe(expected)
    if (expected === 200) expect((await model()).model).toBe(value)
  }
  return { path, call, ok, read, model, choose, put: (input: object) => call(path, input, "PUT") }
}

// A separate, existing workspace hold and cost. A saved goal can neither claim
// them as its own nor spend the ceiling. Retry the exact accounting events.
async function account(env: Env, owner: AgentRef) {
  const post = async (path: string, body: object) => {
    const response = await env.SETTINGS.getByName(agentSettingsName(owner)).fetch("https://settings/" + path, { method: "POST", body: JSON.stringify(body) })
    expect(response.status).toBe(200)
    return response.json()
  }
  const reservation = { conversationID: conversationKey(owner, "work-hold"), reservationID: "pending", costUSD: 0.25 }
  const charge = {
    conversationID: conversationKey(owner, "work-prior"), sessionID: "previous-session", sourceID: "measured-usage",
    date: new Date().toISOString().slice(0, 10), costUSD: 0.5, input: 12, output: 4,
  }
  await post("put", { dailyBudgetUSD: 1 })
  const replay = async () => {
    await post("usage", charge)
    return post("usage/reserve", reservation)
  }
  const receipt = await replay()
  expect(receipt).toMatchObject({ ok: true, reservationID: reservation.reservationID })
  return async (client: Session) => {
    const totals = async () => (await client.ok("/api/usage")).json()
    const before = await totals()
    expect(before).toMatchObject({ reservedUSD: 0.25, costUSD: 0.5, budgetUSD: 1 })
    expect(await replay()).toEqual(receipt)
    expect(await totals()).toMatchObject({ reservedUSD: 0.25, costUSD: 0.5, budgetUSD: 1 })
  }
}

async function replaceProvider(client: Session, original: Plan) {
  await client.choose("novel/disabled", 400)
  expect((await client.model()).model).toBe(source)
  expect(await client.read()).toEqual(original)
  await client.ok(integrations + "/novel/connect/key", { key: "synthetic-key" })
  await client.choose(replacement)
  await client.ok(integrations + "/opencode/connections/cred_login", undefined, "DELETE")
  const accounts = await (await client.ok(integrations + "?refresh=1")).text()
  expect(accounts).toContain("cred_1")
  expect(accounts).not.toMatch(/cred_login|synthetic-key/)
}

async function relogin(env: Env, owner: Login & AgentRef, old: Session, signIn: (email: string) => Promise<Login>) {
  await revokeAuthBinding(env, owner, owner.sessionID)
  const stub = env.SETTINGS.getByName(agentSettingsName(owner))
  await expect(runInDurableObject(stub, (_, state) => state.abort())).rejects.toThrow(/abort/i)
  const fresh = await signIn(owner.email)
  expect(fresh.sessionID).not.toBe(owner.sessionID)
  await ensureSessionBinding(env, { id: fresh.sessionID, userId: fresh.userID })
  const current = await open(env, fresh, old.path)
  for (const url of [old.path, integrations, "/api/usage"]) {
    const denied = await old.call(url)
    expect([401, 403]).toContain(denied.status)
    expect(await denied.text()).not.toMatch(/Reconcile ledger|cred_1|reservedUSD/)
  }
  const staleWrite = await old.put({ ...intent, expectedRevision: 1, spendCeilingUSD: 10 })
  expect([401, 403]).toContain(staleWrite.status)
  return current
}

// Replay an independent fixture observation through the production evidence
// kernel. It is never a grant, a submitted verdict or a stored Work check.
function observe(original: Plan) {
  const inputs = (plan: Plan) => [
    { id: "criteria", revision: plan.decision.criteriaSHA256 },
    { id: "intent", revision: plan.decision.inputSHA256 },
  ]
  const output = { id: "fixture", revision: "abc" }
  const history = [{ id: "check", source: "verified" as const, output, builtFrom: inputs(original) }]
  return (current: Plan) => assessObjectiveEvidence({
    facts: [...inputs(current).map(input => ({ kind: "input" as const, ...input })), { kind: "output", ...output }],
    history,
  }).outputs[0]
}

const intent: ObjectiveWrite = {
  schemaVersion: 1, expectedRevision: 0, unresolvedDecisions: [], spendCeilingUSD: 0.75,
  workOrder: { goal: "Reconcile ledger", constraints: "Use fixtures", acceptanceCriteria: "Totals agree" },
}

async function verifyRevisions(client: Session, original: Plan) {
  const check = observe(original)
  const resumed = await client.read()
  expect(resumed).toEqual(original)
  expect(check(resumed)).toMatchObject({ status: "current" })
  expect(await (await client.put(intent)).json()).toEqual(original)
  const workOrder = { ...intent.workOrder, acceptanceCriteria: "Totals agree per currency" }
  const revision = { ...intent, expectedRevision: 1, workOrder }
  for (const extra of [{ model: replacement }, { harness: "external" }, { decision: resumed.decision }]) {
    expect((await client.put({ ...revision, ...extra })).status).toBe(422)
  }
  expect((await client.put(revision)).status).toBe(200)
  const edited = await client.read()
  expect(edited.history).toEqual([original.current])
  expect(edited.current).toMatchObject({ revision: 2, workOrder })
  expect(edited.decision).toMatchObject({ accepted: false, costUSD: null, status: "unverified" })
  expect(edited.decision.criteriaSHA256).not.toEqual(original.decision.criteriaSHA256)
  expect(check(edited)).toMatchObject({ status: "stale", reason: "input_changed" })
  expect(await (await client.put(revision)).json()).toEqual(edited)
}

export function registerPortabilityTest(environment: () => Env, login: () => Promise<Login & AgentRef>, signIn: (email: string) => Promise<Login>) {
  it("preserves a saved Objective across synthetic provider replacement without transferring execution authority", async ({ onTestFinished }) => {
    // Keep all reads of the daily ledger on the same UTC day, even at midnight.
    vi.useFakeTimers({ toFake: ["Date"] })
    onTestFinished(() => { vi.useRealTimers() })
    const env = environment(), owner = await login()
    const fixture = new ProviderFixture()
    await fixture.install(providerAccountKey(owner))
    const objectiveID = crypto.randomUUID()
    const path = "/api/objectives/" + objectiveID
    const first = await open(env, owner, path)
    const verifyLedger = await account(env, owner)
    const oauth = integrations + "/opencode/connect/oauth"
    await first.ok(oauth, { methodID: "device" })
    expect(await (await first.ok(oauth + "/att_1", {})).json()).toEqual({ status: "complete" })
    await first.choose(source)
    const created = await first.put(intent)
    expect(created.status).toBe(201)
    const saved = await created.json<Plan>()
    expect(saved).toMatchObject({
      objectiveID, current: { revision: 1, spendCeilingUSD: 0.75, workOrder: intent.workOrder },
      decision: { reason: "result_unbound", accepted: false, check: null, costUSD: null },
    })
    expect(JSON.stringify(saved)).not.toMatch(/synthetic-|cred_login/)
    await verifyLedger(first)
    await replaceProvider(first, saved)
    const requests = fixture.requests.length
    const second = await relogin(env, owner, first, signIn)
    expect((await second.model()).model).toBe(replacement)
    await verifyRevisions(second, saved)
    await verifyLedger(second)
    expect(fixture.requests).toHaveLength(requests)
  })
}
