import { objectiveDispatchTests } from "./objective-dispatch"
import { createExecutionContext, runInDurableObject } from "cloudflare:test"
import { expect, it } from "vitest"
import { ensureSessionBinding, revokeAuthBinding } from "../../src/auth-session"
import type { Env } from "../../src/env"
import type { ObjectiveDecisionPacket } from "../../src/objective-acceptance"
import type { ObjectiveRecord, ObjectiveWrite } from "../../src/objective-record"
import type { AgentRef } from "../../src/tenancy"
import { agentSettingsName } from "../../src/vault"
import worker from "../../src/index"
import { browser } from "./agent-switch"

type Login = Parameters<typeof browser>[1]
type Bound = Login & AgentRef
type Client = ReturnType<typeof browser>

const intent: ObjectiveWrite = {
  schemaVersion: 1, expectedRevision: 0,
  workOrder: { goal: "Reconcile invoices", constraints: "Local fixtures only", acceptanceCriteria: "Totals match" },
  spendCeilingUSD: 1.5, unresolvedDecisions: ["Which reporting month?"],
}

function bindings(env: Env, actor: AgentRef) {
  const stub = env.SETTINGS.getByName(agentSettingsName(actor))
  const keys = () => runInDurableObject(stub, async (_, ctx) => [...(await ctx.storage.list()).keys()].sort())
  return { stub, keys }
}

async function open(client: Client, path = "/api/objectives/" + crypto.randomUUID()) {
  const view = await client.read()
  return { path, view, read: () => client.call(view, path),
    put: (input: object = intent) => client.call(view, path, input, "PUT") }
}

async function record(response: Response, status = 200) {
  expect(response.status).toBe(status)
  expect(response.headers.get("cache-control")).toContain("no-store")
  const saved = await response.json<ObjectiveRecord & { decision: ObjectiveDecisionPacket }>()
  const pending = saved.current.unresolvedDecisions.length > 0
  expect(saved.decision).toMatchObject({
    schemaVersion: 1, objectiveRevision: saved.current.revision, accepted: false,
    status: pending ? "blocked" : "unverified", reason: pending ? "unresolved_decisions" : "result_unbound",
    costUSD: null, check: null, result: null,
  })
  return saved
}

async function resume(env: Env, owner: Bound, signIn: (email: string) => Promise<Login>) {
  const first = await open(browser(env, owner))
  const { stub, keys } = bindings(env, owner)
  const before = await keys()
  const created = await record(await first.put(), 201)
  expect(created).toMatchObject({
    schemaVersion: 1, objectiveID: first.path.split("/").pop(), tenantID: owner.tenantID, agentID: owner.agentID,
    history: [], current: { revision: 1, workOrder: intent.workOrder, unresolvedDecisions: intent.unresolvedDecisions, spendCeilingUSD: 1.5 },
  })
  expect(JSON.stringify(created)).not.toContain(owner.sessionID)
  expect((await keys()).filter(key => !before.includes(key)).every(key => key.startsWith("objective-"))).toBe(true)

  await revokeAuthBinding(env, owner, owner.sessionID)
  const denied = await first.read()
  expect(denied.ok).toBe(false)
  await denied.arrayBuffer()
  // Simulate abrupt loss even when the harness retains idle requests.
  await expect(runInDurableObject(stub, (_, state) => state.abort())).rejects.toThrow(/abort/i)
  const login = await signIn(owner.email)
  expect(login.sessionID).not.toBe(owner.sessionID)
  await ensureSessionBinding(env, { id: login.sessionID, userId: login.userID })
  const second = await open(browser(env, login), first.path)
  const cold = bindings(env, owner)
  const after = await cold.keys()
  expect(await record(await second.read())).toEqual(created)
  expect(await record(await second.put())).toEqual(created)
  expect(await cold.keys()).toEqual(after)
}

export async function join(env: Env, owner: Bound, guest: Bound, role: "member" | "admin" = "member") {
  const host = browser(env, owner), peer = browser(env, guest)
  const [home, initial] = await Promise.all([host.read(), peer.read()])
  const team = "/api/workspace/members"
  const revision = async () => (await (await host.call(home, team)).json<{ revision: string }>()).revision
  const issue = await host.call(home, "/api/workspace/invitations", {
    email: guest.email, role, expectedRevision: await revision(),
  })
  const { workspaceID, invitationID, token } = await issue.json<{ workspaceID: string; invitationID: string; token: string }>()
  expect((await peer.call(initial, "/api/workspace/accept", { workspaceID, invitationID, token })).ok).toBe(true)
  const target = { tenantID: owner.tenantID, agentID: owner.agentID }
  expect((await peer.call(initial, "/api/session/agent", target)).ok).toBe(true)
  return {
    host, peer,
    revoke: async () => host.call(home, team, { userID: guest.userID, expectedRevision: await revision() }, "DELETE"),
  }
}

function registerStorageTests(environment: () => Env, login: () => Promise<Bound>) {
  it("refuses to reconstruct an incomplete record or overwrite a missing revision", async () => {
    const env = environment(), owner = await login()
    const doc = await open(browser(env, owner))
    await record(await doc.put(), 201)
    await record(await doc.put({ ...intent, expectedRevision: 1, spendCeilingUSD: 2 }))
    const { stub, keys } = bindings(env, owner)
    const first = (await keys()).find(key => key.startsWith("objective-record:") && key.endsWith(":1"))
    if (!first) throw new Error("Missing revision fixture")
    await runInDurableObject(stub, (_, ctx) => ctx.storage.delete(first))
    expect((await doc.read()).status).toBe(503)
    expect((await doc.put()).status).toBe(503)
  })

  it("refuses anonymous and operator access and requires an explicit live selection", async () => {
    const env = environment(), owner = await login()
    const doc = await open(browser(env, owner))
    await record(await doc.put(), 201)
    for (const headers of [new Headers(), new Headers({ authorization: "Bearer test-token" }), new Headers({ cookie: owner.cookie })]) {
      const request = new Request(env.APP_ORIGIN + doc.path, { headers })
      const response = await worker.fetch(request, env, createExecutionContext())
      expect([401, 403, 404]).toContain(response.status)
      expect(await response.text()).not.toContain(intent.workOrder.goal)
    }
  })
}

export function registerObjectiveTests(environment: () => Env, login: () => Promise<Bound>, signIn: (email: string) => Promise<Login>) {
  registerStorageTests(environment, login)
  objectiveDispatchTests(environment, login)
  it("resumes by ID across revocation, cold storage and fresh sign-in without admitting a turn or hold", async () => {
    const env = environment()
    const noRuntime = { getByName() { throw new Error("Unexpected runtime") } } as unknown as Env["CONVERSATION"]
    await resume({ ...env, CONVERSATION: noRuntime }, await login(), signIn)
  })

  it("preserves both intent revisions after lost acknowledgement and fences parallel editors", async () => {
    const doc = await open(browser(environment(), await login()))
    const first = await Promise.all([doc.put(), doc.put()])
    expect(first.map(response => response.status).sort()).toEqual([200, 201])
    const original = await record(await doc.read())
    const left = { ...intent, expectedRevision: 1, spendCeilingUSD: 0, unresolvedDecisions: [] }
    const right = { ...left, spendCeilingUSD: 2 }
    const [a, b] = await Promise.all([doc.put(left), doc.put(right)])
    expect([a.status, b.status].sort()).toEqual([200, 409])
    const winner = a.ok ? left : right
    const updated = await record(await doc.read())
    expect(updated.current).toMatchObject({ revision: 2, unresolvedDecisions: [], spendCeilingUSD: winner.spendCeilingUSD })
    expect(updated.history).toEqual([original.current])
    expect(updated.decision.inputSHA256).not.toEqual(original.decision.inputSHA256)
    expect(updated.decision.criteriaSHA256).toEqual(original.decision.criteriaSHA256)
    expect(await record(await doc.put(winner))).toEqual(updated)
    expect((await doc.put()).status).toBe(409)
    expect(await record(await doc.put({ ...winner, expectedRevision: 2 }))).toEqual(updated)
  })

  it("isolates creators, agents and stale selections, then blocks the removed member", async () => {
    const env = environment()
    const owner = await login(), guest = await login()
    const personal = await open(browser(env, guest))
    const { host, peer, revoke } = await join(env, owner, guest)
    const shared = await open(peer, personal.path)
    expect((await personal.put()).status).toBe(409)
    expect((await shared.put()).status).toBe(201)
    const other = await open(host, shared.path)
    expect((await other.read()).status).toBe(404)
    expect((await other.put({ ...intent, expectedRevision: 1 })).status).toBe(409)
    expect((await revoke()).ok).toBe(true)
    expect((await shared.read()).status).toBe(403)
    expect((await shared.put()).status).toBe(403)
  })

  it("never accepts a caller verdict and re-evaluates revised criteria after resume", async () => {
    const doc = await open(browser(environment(), await login()))
    const original = await record(await doc.put(), 201)
    const workOrder = { ...intent.workOrder, acceptanceCriteria: "Agent reports all checks passed." }
    const next = { ...intent, expectedRevision: 1, workOrder, unresolvedDecisions: [] }
    for (const extra of [{ decision: { ...original.decision, accepted: true } }, { check: { outcome: "passed" } }, { accepted: true }]) {
      expect((await doc.put({ ...next, ...extra })).status).toBe(422)
    }
    expect(await record(await doc.read())).toEqual(original)
    const changed = await record(await doc.put(next))
    expect(changed.decision.criteriaSHA256).not.toEqual(original.decision.criteriaSHA256)
    expect(changed.decision.inputSHA256).not.toEqual(original.decision.inputSHA256)
    expect(await record(await doc.read())).toEqual(changed)
  })

  it("requires CSRF and narrow versioned edits, without accepting status or caller identity", async () => {
    const client = browser(environment(), await login())
    const doc = await open(client)
    expect((await client.call({ ...doc.view, csrfToken: "" }, doc.path, intent, "PUT")).status).toBe(403)
    for (const extra of [{ subject: "me" }, { status: "accepted" }, { schemaVersion: 2 }, { spendCeilingUSD: -1 }]) {
      expect((await doc.put({ ...intent, ...extra })).status).toBe(422)
    }
    expect((await doc.put({ padding: "x".repeat(32769) })).status).toBe(413)
    expect((await doc.read()).status).toBe(404)
  })
}
