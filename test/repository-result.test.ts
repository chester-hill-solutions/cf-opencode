import { env, runInDurableObject } from "cloudflare:test"
import { Buffer } from "node:buffer"
import { afterEach, beforeAll, expect, it, vi } from "vitest"
// @ts-expect-error SQL fixture loaded as raw text
import migration from "../migrations/0002_auth_identity.sql?raw"
import { sha256Hex } from "../src/control-auth"
import { readApprovedRepositoryResult } from "../src/provider-channel/repository-admission"
import { repositoryBrokerRequest } from "../src/provider-channel/repository-broker"
import type { RepositoryHost } from "../src/provider-channel/repository-broker-authority"
import { recoverRepositoryCall } from "../src/provider-channel/repository-broker-calls"
import { finalizeRepositoryResult, pinRepositoryCheck, recordRepositoryCheck, recoverRepositoryResult } from "../src/provider-channel/repository-result"
import { readRepositoryContinuity } from "../src/provider-channel/repository-continuity"
import { checkKey, resultKey } from "../src/provider-channel/repository-result-proof"
import { channelModel } from "../src/provider-channel/types"
import { PROVIDER_PROXY_HOST, PROVIDER_PROXY_PATH } from "../src/provider-egress"
import { ConversationStore } from "../src/state"
import { agentSettingsName } from "../src/vault"
import { boot, budget, db, grant, prepareTenant } from "./helpers/repository-runtime"
import { applyMigration } from "./helpers/tenancy-schema"

const agent = { tenantID: "runtime", agentID: "bound" }
const settings = () => env.SETTINGS.getByName(agentSettingsName(agent))
const denied = /Repository broker unavailable/
const observed = { workspace: "3".repeat(64), patch: "4".repeat(64), tree: "5".repeat(40), checker: "6".repeat(64) }
const proof = { ...observed, completed: true }

beforeAll(async () => {
  await applyMigration(db, migration)
  await prepareTenant()
})
afterEach(() => { vi.unstubAllGlobals() })

// Synthetic signing fixture. The separate OpenCode smoke checks the actual Git tree.
async function verifier() {
  const pair = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"])
  if (!("privateKey" in pair)) throw new Error("Missing signing key")
  const { privateKey } = pair
  const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("hex")
  async function sign(check: typeof observed & { assignment: string; criteria: string; pass: boolean; completed: boolean }) {
    const { assignment, criteria, checker, tree, workspace, patch, pass, completed } = check
    const payload = JSON.stringify(["repository-check-v1", assignment, criteria, checker, tree, workspace, patch, pass, completed])
    const signed = await crypto.subtle.sign("Ed25519", privateKey, new TextEncoder().encode(payload))
    return { ...check, signature: Buffer.from(signed).toString("hex") }
  }
  return { publicKey, sign }
}

async function send(host: RepositoryHost, token: string, step: string, expected = 200) {
  const response = await repositoryBrokerRequest(host, new Request("http://" + PROVIDER_PROXY_HOST + PROVIDER_PROXY_PATH, {
    method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ model: channelModel, messages: [{ role: "user", content: "fixture-only-" + step }] }),
  }))
  expect(response.status).toBe(expected)
  await response.arrayBuffer()
}

async function fixture() {
  const run = await grant()
  const { key, turnID } = run.current
  const stub = () => env.CONVERSATION.getByName(key)
  const withHost = <T>(fn: (host: RepositoryHost) => Promise<T>) =>
    runInDurableObject(stub(), (_, ctx) => fn(run.host(ctx.storage)))
  const request = { agent, userID: run.userID, objectiveID: run.record.objectiveID }
  const verifierKey = await verifier()
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({
    choices: [{ message: { role: "assistant", content: "synthetic output" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
  })))
  const pin = await runInDurableObject(stub(), async (_, ctx) => {
    const { host, token } = await boot(run, ctx.storage)
    const pinned = await pinRepositoryCheck(host, observed.checker, verifierKey.publicKey)
    for (const step of ["read", "patch", "finish"]) await send(host, token, step)
    await recoverRepositoryCall(host)
    return pinned
  })
  const check = { ...observed, assignment: pin.assignment, criteria: pin.criteria, pass: true, completed: true }
  const signed = await verifierKey.sign(check)
  const capture = () => withHost(host => recordRepositoryCheck(host, signed))
  const finish = () => withHost(host => finalizeRepositoryResult(host, proof))
  expect(fetch).toHaveBeenCalledTimes(3)
  return { withHost, key, turnID, request, capture, finish, signed, check, sign: verifierKey.sign, goal: run.goal }
}

type Fixture = Awaited<ReturnType<typeof fixture>>

async function digest(key: string) {
  const hash = async (ctx: DurableObjectState) => sha256Hex(JSON.stringify([...await ctx.storage.list()]))
  return Promise.all([
    runInDurableObject(settings(), (_, ctx) => hash(ctx)),
    runInDurableObject(env.CONVERSATION.getByName(key), (_, ctx) => hash(ctx)),
  ])
}

async function restart({ key, request }: Fixture) {
  const before = await digest(key)
  await expect(runInDurableObject(env.CONVERSATION.getByName(key), (_, ctx) => ctx.abort())).rejects.toThrow(/abort/i)
  await expect(runInDurableObject(settings(), (_, ctx) => ctx.abort())).rejects.toThrow(/abort/i)
  const unchanged = async () => {
    expect(await digest(key)).toEqual(before)
    expect(fetch).toHaveBeenCalledTimes(3)
  }
  return { unchanged, request }
}

async function stored(key: string) {
  return runInDurableObject(env.CONVERSATION.getByName(key), (_, ctx) =>
    Promise.all([ctx.storage.get(checkKey), ctx.storage.get(resultKey)]))
}

// Fail after the write callback but before the transaction commits.
async function withCommitFailure(host: RepositoryHost, write: (host: RepositoryHost) => Promise<unknown>) {
  let interrupted = false
  const storage: RepositoryHost["storage"] = {
    get: <T>(key: string) => host.storage.get<T>(key),
    transaction: <T>(fn: (txn: DurableObjectTransaction) => Promise<T>) => host.storage.transaction(async txn => {
      await fn(txn)
      interrupted = true
      throw new Error("Simulated interrupted result commit")
    }),
  }
  await expect(write({ ...host, storage })).rejects.toThrow()
  return interrupted
}

// Read-only resolver receives the conversation key from Settings. No pin, branch
// credential, session, previous Work locator or captured proof is supplied.
function reader(onRead?: () => Promise<unknown>) {
  const storageFor = vi.fn((key: string) => ({
    get: async <T>(name: string) => {
      const value = await runInDurableObject(env.CONVERSATION.getByName(key), (_, ctx) => ctx.storage.get<T>(name))
      await onRead?.()
      return value
    },
  }))
  const host = { env: { ...env, TENANCY: db, BRANCH_MCP_GRANTS: undefined }, storageFor }
  return { storageFor, read: (request: Fixture["request"]) => recoverRepositoryResult(host, request) }
}

it("refuses the first model request until the independent checker has been pinned", async () => {
  const run = await grant()
  vi.stubGlobal("fetch", vi.fn())
  await runInDurableObject(env.CONVERSATION.getByName(run.current.key), async (_, ctx) => {
    const { host, token } = await boot(run, ctx.storage)
    await send(host, token, "before pin", 403)
    const { publicKey } = await verifier()
    await pinRepositoryCheck(host, observed.checker, publicKey)
    await expect(pinRepositoryCheck(host, "7".repeat(64), publicKey)).rejects.toThrow()
    await expect(pinRepositoryCheck(host, observed.checker, (await verifier()).publicKey)).rejects.toThrow()
  })
  expect(fetch).not.toHaveBeenCalled()
  expect(await budget()).toMatchObject({ costUSD: 0, reservedUSD: 0 })
})

it("recovers one exact result concurrently without dispatch, publication or a new charge", async () => {
  const f = await fixture()
  await f.capture()
  const [first, second] = await Promise.all([f.finish(), f.finish()])
  expect(second).toEqual(first)
  const { request, unchanged } = await restart(f)
  const { read, storageFor } = reader()
  const [receipt, repeat] = await Promise.all([read(request), read(request)])
  expect(storageFor.mock.calls).toEqual([[f.key], [f.key]])
  expect(repeat).toEqual(receipt)
  expect(receipt).toMatchObject({
    ...observed, objectiveID: request.objectiveID, objectiveRevision: 1, turnID: f.turnID,
    status: "verified-local", execution: "completed", check: "passed", historical: false,
    settledCalls: 3, accepted: false, heldUSD: 0, cancellation: "none",
  })
  expect(receipt.costUSD).toBeCloseTo(0.00006, 10)
  expect(receipt.knownUSD).toBe(receipt.costUSD)
  expect(JSON.stringify(receipt)).not.toMatch(/credential|signature|sessionID|userID|approvalID|synthetic output|fixture-only-/)
  expect(JSON.stringify(receipt)).not.toContain(f.key)
  await unchanged()
})

it("rolls back a foreign operation and prevents replacing the first selection on replay", async () => {
  const f = await fixture()
  const selection = { operationID: f.turnID + ":patch_contract", parentRevision: crypto.randomUUID(), revisionID: crypto.randomUUID() }
  const seal = (value: typeof selection) => f.withHost(host => finalizeRepositoryResult(host, proof, f.signed, value))
  await expect(seal({ ...selection, operationID: "other:patch_contract" })).rejects.toThrow(denied)
  expect(await readApprovedRepositoryResult(env, f.request)).toMatchObject({ check: "missing", tree: null })
  const first = await seal(selection)
  expect(first.recordedSelection).toEqual(selection)
  expect(await seal(selection)).toEqual(first)
  await expect(seal({ ...selection, revisionID: crypto.randomUUID() })).rejects.toThrow(denied)
  expect(await f.finish()).toEqual(first)
})

it("never retrofits a locator onto a sealed result or reconstructs without one", async () => {
  const f = await fixture()
  await f.capture()
  const first = await f.finish()
  const selection = { operationID: f.turnID + ":patch_contract", parentRevision: crypto.randomUUID(), revisionID: crypto.randomUUID() }
  await expect(f.withHost(host => finalizeRepositoryResult(host, proof, f.signed, selection))).rejects.toThrow(denied)
  const reconstruct = vi.fn(async () => { throw new Error("Unexpected lookup") })
  await expect(readRepositoryContinuity(env, f.request, reconstruct)).rejects.toThrow(denied)
  expect(reconstruct).not.toHaveBeenCalled()
  expect(await f.finish()).toEqual(first)
})

it("recovers the exact original receipt through the approved conversation RPC after restart", async () => {
  const f = await fixture()
  await f.capture()
  const original = await f.finish()
  const { request, unchanged } = await restart(f)
  expect(await readApprovedRepositoryResult(env, request)).toEqual(original)
  expect(await env.CONVERSATION.getByName(f.key).readRepositoryResult(request)).toEqual(original)
  await unchanged()
})

it("refuses another owner, revoked verification and a different conversation RPC", async () => {
  const f = await fixture()
  await f.capture()
  await f.finish()
  const { request, unchanged } = await restart(f)
  await expect(readApprovedRepositoryResult(env, { ...request, userID: "peer" })).rejects.toThrow(denied)
  const set = (n: number) => db.prepare('UPDATE "user" SET email_verified=? WHERE id=?').bind(n, request.userID).run()
  try {
    await set(0)
    await expect(readApprovedRepositoryResult(env, request)).rejects.toThrow(denied)
  } finally {
    await set(1)
  }
  const other = env.CONVERSATION.getByName(f.key + "-other")
  // A copy of the original records is not authority to serve the result.
  const rows = await runInDurableObject(env.CONVERSATION.getByName(f.key), (_, ctx) => ctx.storage.list())
  await runInDurableObject(other, (_, ctx) => ctx.storage.put(Object.fromEntries(rows)))
  expect(await other.readRepositoryResult(request)).toBeNull()
  await unchanged()
})

async function revise(f: Fixture) {
  const workOrder = { ...f.goal.write.workOrder, acceptanceCriteria: "A different standard" }
  const changed = await f.goal.store({ write: { ...f.goal.write, workOrder, expectedRevision: 1 } })
  expect(changed.status).toBe(200)
}

it("keeps the original revision and settled spend as history after the goal changes", async () => {
  const f = await fixture()
  await f.capture()
  const original = await f.finish()
  await revise(f)
  const { request, unchanged } = await restart(f)
  const old = await reader().read(request)
  expect(old).toMatchObject({ historical: true, objectiveRevision: 1, turnID: f.turnID, accepted: false,
    criteria: f.check.criteria, costUSD: original.costUSD, patch: observed.patch })
  await unchanged()
})

it("marks the result historical if the saved goal changes during recovery", async () => {
  const f = await fixture()
  await f.capture()
  await f.finish()
  const { request } = await restart(f)
  const edit = vi.fn(async () => {}).mockImplementationOnce(() => revise(f))
  const result = await reader(edit).read(request)
  expect(edit).toHaveBeenCalled()
  expect(result).toMatchObject({
    historical: true, objectiveRevision: 1, turnID: f.turnID, accepted: false, criteria: f.check.criteria,
  })
  expect(result.costUSD).toBeCloseTo(0.00006, 10)
  expect(fetch).toHaveBeenCalledTimes(3)
})

it("denies peers and suppresses the result when the owner's verification changes mid-read", async () => {
  const f = await fixture()
  await f.capture()
  await f.finish()
  const { request, unchanged } = await restart(f)
  const cold = reader()
  const wrongAgent = { ...agent, agentID: "other" }
  await expect(cold.read({ ...request, userID: "other" })).rejects.toThrow(denied)
  await expect(cold.read({ ...request, agent: wrongAgent })).rejects.toThrow(denied)
  await expect(cold.read({ ...request, objectiveID: crypto.randomUUID() })).rejects.toThrow(denied)
  expect(cold.storageFor).not.toHaveBeenCalled()
  const set = (n: number) => db.prepare('UPDATE "user" SET email_verified=? WHERE id=?').bind(n, request.userID).run()
  const revoke = vi.fn(async () => {}).mockImplementationOnce(async () => { await set(0) })
  try {
    await expect(reader(revoke).read(request)).rejects.toThrow(denied)
    expect(revoke).toHaveBeenCalled()
  } finally {
    await set(1)
  }
  await unchanged()
})

it("refuses a forged checker and patch, a stale assignment, and a conflicting finalization", async () => {
  const f = await fixture()
  const late = await verifier()
  await expect(f.withHost(host => pinRepositoryCheck(host, observed.checker, late.publicKey))).rejects.toThrow()
  const forged = { checker: "7".repeat(64), patch: "8".repeat(64) }
  const badAssignment = await f.sign({ ...f.check, assignment: "9".repeat(64) })
  const changedChecker = await f.sign({ ...f.check, ...forged })
  const wrongKey = await (await verifier()).sign(f.check)
  for (const bad of [badAssignment, changedChecker, wrongKey, { ...f.signed, patch: forged.patch }]) {
    await expect(f.withHost(host => recordRepositoryCheck(host, bad))).rejects.toThrow()
  }
  await f.capture()
  await expect(f.withHost(host => finalizeRepositoryResult(host, { ...proof, ...forged }))).rejects.toThrow()
  const original = await f.finish()
  await expect(f.withHost(host => finalizeRepositoryResult(host, { ...proof, completed: false }))).rejects.toThrow()
  const { request, unchanged } = await restart(f)
  expect(await reader().read(request)).toMatchObject({ patch: observed.patch, status: "verified-local", costUSD: original.costUSD })
  await unchanged()
})

it("closes Work as failed for a completed attempt that fails its signed check", async () => {
  const f = await fixture()
  const failed = await f.sign({ ...f.check, pass: false })
  await f.withHost(host => recordRepositoryCheck(host, failed))
  await f.finish()
  const { request, unchanged } = await restart(f)
  const result = await reader().read(request)
  expect(result).toMatchObject({
    status: "failed", check: "failed", accepted: false, heldUSD: 0, execution: "completed",
  })
  expect(result.costUSD).toBeCloseTo(0.00006, 10)
  const stub = env.CONVERSATION.getByName(f.key)
  const state = await runInDurableObject(stub, (_, ctx) => new ConversationStore(ctx.storage).get())
  expect(state.phase).toBe("idle")
  expect(state.turnID).toBeUndefined()
  const turn = state.turns?.find(row => row.id === f.turnID)
  expect(turn?.state).toBe("failed")
  expect(turn).not.toHaveProperty("failureReason")
  await unchanged()
})

it("an unsigned first writer cannot assert an effect or block the genuine receipt", async () => {
  const f = await fixture()
  const fabricated = { ...proof, tree: "7".repeat(40), patch: "8".repeat(64), workspace: "9".repeat(64) }
  const first = await f.withHost(host => finalizeRepositoryResult(host, fabricated))
  const absent = { check: "missing", tree: null, patch: null, workspace: null, execution: "unresolved", accepted: false }
  expect(first).toMatchObject({ ...absent, status: "unverified" })
  const { request, unchanged } = await restart(f)
  const { read } = reader()
  expect(await read(request)).toMatchObject({ ...absent, status: "unverified" })
  await unchanged()
  await f.capture()
  expect(await read(request)).toMatchObject({ ...absent, status: "pending" })
  await f.finish()
  expect(await read(request)).toMatchObject({ ...observed, status: "verified-local", accepted: false })
  expect(fetch).toHaveBeenCalledTimes(3)
})

it("a passed check cannot relabel an interrupted run as completed", async () => {
  const f = await fixture()
  const interrupted = await f.sign({ ...f.check, completed: false })
  await f.withHost(host => recordRepositoryCheck(host, interrupted))
  await expect(f.finish()).rejects.toThrow()
  await f.withHost(host => finalizeRepositoryResult(host, { ...proof, completed: false }))
  const { request, unchanged } = await restart(f)
  expect(await reader().read(request)).toMatchObject({
    status: "interrupted", execution: "interrupted", check: "passed", accepted: false, settledCalls: 3,
  })
  await unchanged()
})

it("keeps spend visible if result persistence fails after a valid check", async () => {
  const f = await fixture()
  await f.capture()
  const ledger = await budget()
  const interrupted = await f.withHost(host => withCommitFailure(host, next => finalizeRepositoryResult(next, proof)))
  const { request, unchanged } = await restart(f)
  expect(interrupted).toBe(true)
  const receipt = await reader().read(request)
  expect(receipt).toMatchObject({
    turnID: f.turnID, status: "pending", accepted: false, execution: "unresolved", check: "missing",
    tree: null, patch: null, workspace: null, heldUSD: 0, costUSD: ledger.costUSD,
  })
  await unchanged()
})

it("rolls back an interrupted atomic finalize, then recovers one result from concurrent retries", async () => {
  const f = await fixture()
  const ledger = await budget()
  expect(await f.withHost(host => withCommitFailure(host, next => finalizeRepositoryResult(next, proof, f.signed)))).toBe(true)
  expect(await stored(f.key)).toEqual([undefined, undefined])
  const { request, unchanged } = await restart(f)
  expect(await readApprovedRepositoryResult(env, request)).toMatchObject({
    turnID: f.turnID, status: "unverified", accepted: false, execution: "unresolved", check: "missing",
    tree: null, patch: null, workspace: null, heldUSD: 0, costUSD: ledger.costUSD,
  })
  await unchanged()
  const finish = () => f.withHost(host => finalizeRepositoryResult(host, proof, f.signed))
  const [first, second] = await Promise.all([finish(), finish()])
  expect(second).toEqual(first)
  expect(first).toMatchObject({
    ...observed, objectiveID: request.objectiveID, turnID: f.turnID,
    status: "verified-local", execution: "completed", check: "passed", accepted: false, heldUSD: 0, settledCalls: 3,
  })
  expect(await readApprovedRepositoryResult(env, request)).toEqual(first)
  expect(await budget()).toEqual(ledger)
  expect(fetch).toHaveBeenCalledTimes(3)
})

it("rejects a mismatched first observation, conflicting signed retry and a sealed result without its check", async () => {
  const f = await fixture()
  await expect(f.withHost(host => finalizeRepositoryResult(host, { ...proof, tree: "7".repeat(40) }, f.signed))).rejects.toThrow(denied)
  expect(await stored(f.key)).toEqual([undefined, undefined])
  const original = await f.withHost(host => finalizeRepositoryResult(host, proof, f.signed))
  const conflictingProof = { ...proof, patch: "8".repeat(64) }
  const conflicting = await f.sign({ ...f.check, patch: conflictingProof.patch })
  await expect(f.withHost(host => finalizeRepositoryResult(host, conflictingProof, conflicting))).rejects.toThrow(denied)
  expect(await readApprovedRepositoryResult(env, f.request)).toEqual(original)
  await runInDurableObject(env.CONVERSATION.getByName(f.key), (_, ctx) => ctx.storage.delete(checkKey))
  const { request, unchanged } = await restart(f)
  await expect(f.withHost(host => finalizeRepositoryResult(host, proof, f.signed))).rejects.toThrow(denied)
  await expect(readApprovedRepositoryResult(env, request)).rejects.toThrow(denied)
  expect(await env.CONVERSATION.getByName(f.key).readRepositoryResult(request)).toBeNull()
  await unchanged()
})

it("rejects a substituted signature after the original check and result were saved", async () => {
  const f = await fixture()
  await f.capture()
  await f.finish()
  const replacement = await (await verifier()).sign(f.check)
  await f.withHost(host => host.storage.transaction(async txn => {
    const key = "repository-check-proof:v1"
    expect(await txn.get(key)).toMatchObject(f.signed)
    await txn.put(key, replacement)
  }))
  const { request, unchanged } = await restart(f)
  await expect(reader().read(request)).rejects.toThrow(denied)
  await unchanged()
})

it("refuses a saved result when its original Settings charge disappears", async () => {
  const f = await fixture()
  await f.capture()
  await f.finish()
  await runInDurableObject(settings(), async (_, ctx) => {
    const rows = await ctx.storage.list({ prefix: "usage-source:" })
    expect(rows.size).toBe(3)
    const [first] = rows.keys()
    if (!first) throw new Error("Expected a stored charge")
    await ctx.storage.delete(first)
  })
  const { request, unchanged } = await restart(f)
  await expect(reader().read(request)).rejects.toThrow(denied)
  await unchanged()
})
