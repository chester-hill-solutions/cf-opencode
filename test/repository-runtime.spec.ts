import { codingReview } from "../bench/hybrid/authority/coding-decision"
import { inspectCoding, witness, type TrustedVerifierIdentity } from "../bench/hybrid/authority/reader"
import { env, runInDurableObject } from "cloudflare:test"
import { beforeAll, expect, it, vi } from "vitest"
// @ts-expect-error SQL fixture loaded as raw text
import migration from "../migrations/0002_auth_identity.sql?raw"
import { applyMigration } from "./helpers/tenancy-schema"
import { boot, budget, db, grant, prepareTenant, secret } from "./helpers/repository-runtime"
import { reviewPlan, verdict, type Proof } from "./helpers/repository-verdict"
import { sha256Hex } from "../src/control-auth"
import { agentSettingsName } from "../src/vault"
import {
  finalizeRepositoryResult, pinRepositoryCheck, recoverRepositoryResult,
  type RepositoryCheck, type RepositoryProof,
} from "../src/provider-channel/repository-result"
import { admitRepository, captureApprovedRepositorySource, readApprovedRepositoryResult, readApprovedRepositorySource, recoverRepository, verifiedRepositoryIdentity } from "../src/provider-channel/repository-admission"
import { repositoryBrokerRequest } from "../src/provider-channel/repository-broker"
import * as broker from "../src/provider-channel/repository-broker"
import * as admission from "../src/provider-channel/repository-admission"
import { exchange, interrupt, readSelection, verifyJoined, type Selection } from "./helpers/repository-continuity"
import { selectionKey } from "../src/provider-channel/repository-continuity"
import { readSession, recoverRepositoryCall } from "../src/provider-channel/repository-broker-calls"
import { repositorySpend } from "../src/provider-channel/repository-spend"
import { turnStatusReceipt } from "../src/conversation/turn-replies"
import { ConversationStore } from "../src/state"
import { Settings } from "../src/settings-do"
import type { RepositoryHost } from "../src/provider-channel/repository-broker-authority"
import { orders, pilot } from "../integrations/harness/objective-spec"
import { PROVIDER_PROXY_HOST, PROVIDER_PROXY_PATH } from "../src/provider-egress"
import { sourceCheckpointSHA256 } from "../src/workspace-source-checkpoint"

// "complete" reaches the call limit. Recovery then retires its slot.
// "stop" is requested before the third dispatch, "late" while it is in flight.
const scenarios = {
  failed: { status: 200, sends: 3, charged: 3, stop: "recovery" },
  complete: { status: 200, sends: 3, charged: 3, stop: "recovery" },
  stop: { status: 403, sends: 2, charged: 2, stop: "requested" },
  late: { status: 403, sends: 3, charged: 3, stop: "requested" },
  settling: { status: 403, sends: 3, charged: 3, stop: "recovery" },
  unknown: { status: 502, sends: 3, charged: 2, stop: "unknown" },
} as const
type Mode = keyof typeof scenarios

const completedTurn = (mode: Mode) => mode === "complete" || mode === "failed"
const joinedTurn = (mode: Mode) => completedTurn(mode) || mode === "unknown"

beforeAll(async () => { await applyMigration(db, migration); await prepareTenant() })

function completion(step: number, mode: Mode) {
  const path = "contract.json"
  const name = step === 1 ? "read" : "patch"
  const input = step === 1 ? { path } : { patchText: `*** Begin Patch\n*** Update File: contract.json\n@@\n-{"unit":"cent","scale":100}\n+{"unit":"mill","scale":${mode === "failed" ? 999 : 1000}}\n*** End Patch` }
  const fn = { name, arguments: JSON.stringify(input) }
  const action = { id: name + "_contract", type: "function", function: fn }
  const message = { role: "assistant", ...(step === 3 ? { content: "Edit applied." } : { content: null, tool_calls: [action] }) }
  return Response.json({ choices: [{ message, finish_reason: step === 3 ? "stop" : "tool_calls" }],
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })
}

function syntheticProvider(cancel: () => Promise<void>, mode: Mode) {
  let calls = 0
  vi.stubGlobal("fetch", vi.fn(async (request: Request) => {
    if (request.url !== "https://api.openai.com/v1/chat/completions" || request.headers.get("authorization") !== "Bearer " + secret) {
      throw new Error("Unexpected model request")
    }
    const body = await request.json<{ messages: { role: string; tool_call_id?: string; content?: string }[] }>()
    expect(body.messages.filter(m => m.role === "user").map(m => m.content)).toEqual([orders.contract.goal])
    const tools = body.messages.filter(m => m.role === "tool").map(m => m.tool_call_id)
    expect(tools).toEqual(["read_contract", "patch_contract"].slice(0, calls))
    calls++
    if (calls === 3 && mode === "late") await cancel()
    if (calls === 3 && mode === "unknown") throw new Error("Synthetic transport interruption")
    return completion(calls, mode)
  }))
  return () => calls
}

function request(token: string, body: string) {
  return new Request("http://" + PROVIDER_PROXY_HOST + PROVIDER_PROXY_PATH, {
    method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body,
  })
}

// Lose only the acknowledgement. The real Settings ledger has applied
// the usage event and the broker still owns its unresolved reservation.
function interruptLedger() {
  const send = Settings.prototype.fetch
  let interrupted = false
  vi.spyOn(Settings.prototype, "fetch").mockImplementation(async function (this: Settings, req) {
    const result = await send.call(this, req)
    if (interrupted || new URL(req.url).pathname !== "/usage" || !result.ok) return result
    await result.arrayBuffer()
    interrupted = true
    return new Response(null, { status: 503 })
  })
  return () => interrupted
}

type Wire = { body: string; sessionID: string }

async function stepResponse(mode: Mode, step: number, ready: Awaited<ReturnType<typeof boot>>, wire: Wire) {
  if (step === 3 && mode === "stop") await ready.cancel()
  const lost = step === 3 && mode === "settling" ? interruptLedger() : undefined
  const reply = await repositoryBrokerRequest(ready.host, request(ready.token, wire.body))
  if (lost) expect(lost()).toBe(true)
  const text = await reply.text()
  expect(reply.status).toBe(step < 3 ? 200 : scenarios[mode].status)
  if (!reply.ok) expect(text).toBe("")
  expect(text.includes(secret)).toBe(false)
  return text
}

type Boot = Awaited<ReturnType<typeof boot>>
type Spend = Awaited<ReturnType<typeof repositorySpend>>

async function execute(mode: Mode, ready: Boot) {
  const { current, token, sessionID, cancel } = ready
  const sent = syntheticProvider(cancel, mode)
  const plan = await reviewPlan(ready.host, ready.store, ready.record)
  if (!plan || plan.turnID !== current.turnID) throw new Error("Missing authorized turn")
  const verifier = await exchange<TrustedVerifierIdentity>({ pin: true })
  const { checker, publicKey } = verifier
  const pinned = await pinRepositoryCheck(ready.host, checker, publicKey)
  expect(pinned).toMatchObject({ assignment: plan.assignment, criteria: plan.criteria, checker })
  const verified = await verifiedRepositoryIdentity(env, {
    agent: { tenantID: ready.record.tenantID, agentID: ready.record.agentID },
    userID: ready.userID, objectiveID: plan.runID,
  })
  expect(verified).toMatchObject({
    key: ready.approval.key, ownerHash: ready.approval.ownerHash,
    objectiveID: plan.runID, turnID: plan.turnID,
    approvalSHA256: await sha256Hex(JSON.stringify(ready.approval)),
  })
  const sourcePlan = {
    ...plan, repository: current.repository, objectiveRevision: ready.approval.objectiveRevision,
    approvalSHA256: verified.approvalSHA256, key: verified.key, ownerHash: verified.ownerHash,
  }
  // The portable controller records the association at admission, before any launch plan reaches continuity.
  const admitted = await exchange<{ storeID: string; associationSHA256: string; created: boolean }>({
    admit: { identity: verified, repository: current.repository },
  })
  expect(admitted.created).toBe(true)
  expect(admitted.storeID).toMatch(/^[0-9a-f-]{36}$/)
  expect(admitted.associationSHA256).toMatch(/^[0-9a-f]{64}$/)
  const duplicate = await exchange<typeof admitted>({ admit: { identity: verified, repository: current.repository } })
  expect(duplicate).toEqual({ ...admitted, created: false })
  const start = { ...sourcePlan, mode, sessionID, token }
  let wire = await exchange<Wire>({ start })
  for (let step = 1; step <= 3; step++) {
    expect(wire.sessionID).toBe(sessionID)
    expect(wire.body.includes(secret)).toBe(false)
    const text = await stepResponse(mode, step, ready, wire)
    expect(sent()).toBe(Math.min(step, scenarios[mode].sends))
    if (step === 3) {
      const captured = await exchange<{ capture: { patch: string; sha256: string } }>({ finish: text })
      const preRecovery = await repositorySpend(ready.host)
      const preBudget = await budget()
      await recoverRepositoryCall(ready.host)
      return { token, body: wire.body, plan: sourcePlan, approval: ready.approval, checker, publicKey, verifier, ...captured, preRecovery, preBudget }
    } else wire = await exchange<Wire>({ reply: text })
  }
  throw new Error("Missing result")
}

async function verifySettlement(host: RepositoryHost, mode: Mode, before?: Spend, priorBudget?: Awaited<ReturnType<typeof budget>>) {
  const prior = before ?? await repositorySpend(host)
  const { charged: known, sends: count, stop } = scenarios[mode]
  expect(prior.knownUSD).toBeCloseTo(known * 0.00002, 10)
  if (mode === "settling") {
    expect(prior.attempts.at(-1)?.phase).toBe("settling")
    expect(priorBudget ?? await budget()).toMatchObject({ reservedUSD: 0.266 })
  }
  if (completedTurn(mode)) expect(prior.stop).toBe("call_limit")
  await recoverRepositoryCall(host)
  const spend = await repositorySpend(host)
  await recoverRepositoryCall(host)
  expect(await repositorySpend(host)).toEqual(spend)
  expect(spend).toMatchObject({ stop, ledgerConfirmed: mode !== "unknown", slot: "contract", envelopeUSD: 0.798 })
  expect(spend.attempts).toHaveLength(count)
  expect(new Set(spend.attempts.map(a => a.reservationID)).size).toBe(count)
  expect(spend.attempts.map(a => a.phase)).toEqual(mode === "unknown"
    ? ["settled", "settled", "uncertain"] : Array(count).fill("settled"))
  expect(spend.costUSD).toBe(mode === "unknown" ? null : prior.knownUSD)
  expect(spend.unconfirmedReservationUSD).toBe(mode === "unknown" ? 0.266 : 0)
  const ledger = await budget()
  expect(ledger.costUSD).toBeCloseTo(known * 0.00002, 10)
  expect(ledger.reservedUSD).toBe(mode === "unknown" ? 0.266 : 0)
  return spend
}

const agent = { tenantID: "runtime", agentID: "bound" }
const settings = () => env.SETTINGS.getByName(agentSettingsName(agent))
const conversation = (key: string) => env.CONVERSATION.getByName(key)
const digest = (value: unknown) => sha256Hex(JSON.stringify(value))
const denied = /Repository broker unavailable/
const encodePatch = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))
const decodePatch = (value: string) => Uint8Array.from(atob(value), char => char.charCodeAt(0))

type Identity = { agent: typeof agent; userID: string; objectiveID: string }

function reader() {
  const storageFor = (key: string) => ({
    get: <T>(name: string) => runInDurableObject(conversation(key), (_, ctx) => ctx.storage.get<T>(name)),
  })
  return { env: { ...env, TENANCY: db, BRANCH_MCP_GRANTS: undefined }, storageFor }
}

async function snapshot(key: string) {
  const hash = async (state: DurableObjectState) => digest([...await state.storage.list()])
  return Promise.all([
    runInDurableObject(settings(), (_, ctx) => hash(ctx)),
    runInDurableObject(conversation(key), (_, ctx) => hash(ctx)),
  ])
}

async function loseAcknowledgement(context: Context, evidence: { proof: RepositoryProof; check: RepositoryCheck; join: Selection }, identity: Identity) {
  const { host, granted, store } = context
  const local = { env: reader().env, storageFor: () => host.storage }
  await interrupt(host, evidence, false)
  expect(await host.storage.get(selectionKey)).toBeUndefined()
  const rolledBack = await recoverRepositoryResult(local, identity)
  expect(rolledBack).toMatchObject({
    turnID: granted.current.turnID, status: evidence.proof.completed ? "unverified" : "unsettled", execution: "unresolved", check: "missing",
    tree: null, workspace: null, patch: null, accepted: false,
  })
  expect(await store.getTurn(granted.current.turnID)).toMatchObject({ state: "running" })
  expect(fetch).toHaveBeenCalledTimes(3)
  // No retry or warm lookup between the lost reply and eviction.
  const observed = await interrupt(host, evidence, true)
  if (!observed) throw new Error("Missing commit observation")
  return observed
}

async function persist(context: Context, proof: Proof, identity: Identity, join?: Selection) {
  const { host, granted, store } = context
  const { tree, patch, workspace, checker, completed, check } = proof
  if (!check) throw new Error("Missing independent proof")
  const observed = { tree, patch, workspace, checker, completed }
  if (!completed) await expect(finalizeRepositoryResult(host, observed, { ...check, completed: true })).rejects.toThrow(denied)
  const finish = () => finalizeRepositoryResult(host, observed, check)
  const forge = () => finalizeRepositoryResult(host, { ...observed, completed: !completed }, check)
  await expect(forge()).rejects.toThrow(denied)
  if (join) return loseAcknowledgement(context, { proof: observed, check, join }, identity)
  const result = await finish()
  expect(await finish()).toEqual(result)
  await expect(forge()).rejects.toThrow(denied)
  await expect(finalizeRepositoryResult(host, { ...observed, patch: "0".repeat(64) }, check)).rejects.toThrow(denied)
  expect(result).toMatchObject({
    objectiveID: identity.objectiveID, objectiveRevision: granted.record.current.revision, turnID: granted.current.turnID,
    assignment: check.assignment, criteria: check.criteria, base: pilot.expectedBaseCommit, tree, patch, workspace, checker,
  })
  expect((await store.get()).turns).toHaveLength(1)
  return digest(result)
}

type Replay = {
  token: string
  body: string
  approval: Boot["approval"]
  proof: Proof
  preRecovery: Spend
  preBudget: Awaited<ReturnType<typeof budget>>
}

async function inspect(context: Context, replay: Replay, mode: Mode) {
  const { host, granted, store } = context
  const { turnID, intent } = granted.current
  if (mode === "stop" || mode === "late") {
    const turn = await store.getTurn(turnID)
    expect(turn?.cancellation).toMatchObject({ requested: true, observedStop: false, settled: false })
  }
  expect((await repositoryBrokerRequest(host, request(replay.token, replay.body))).status).toBe(403)
  expect(await repositorySpend(host)).toMatchObject({ turnID, objectiveID: intent.objectiveID })
  const spend = await verifySettlement(host, mode, replay.preRecovery, replay.preBudget)
  const plan = await reviewPlan(host, store, granted.record)
  const result = verdict(plan, spend, replay.proof)
  if (mode === "complete") {
    expect(result).toBe("verified-local")
    expect(await admitRepository(host, replay.approval)).toMatchObject({
      created: false, turnID, sessionID: replay.approval.sessionID,
    })
    expect((await store.get()).turns).toHaveLength(1)
    expect(await repositorySpend(host)).toEqual(spend)
    await rejectInvalidEvidence(context, spend, replay.proof)
  } else if (mode === "failed") expect(result).toBe("failed")
  else expect(result).toBe(mode === "unknown" ? "unsettled" : "interrupted")
}

async function perform(mode: Mode) {
  const granted = await grant()
  const { key, turnID } = granted.current
  const identity = { agent, userID: granted.userID, objectiveID: granted.record.objectiveID }
  const stage = await runInDurableObject(conversation(key), async (_, ctx) => execute(mode, await boot(granted, ctx.storage)))
  await expect(runInDurableObject(conversation(key), (_, ctx) => ctx.abort())).rejects.toThrow(/abort/i)
  const patch = decodePatch(stage.capture.patch)
  expect(await sourceCheckpointSHA256(patch)).toBe(stage.capture.sha256)
  const snapshot = await captureApprovedRepositorySource(env, {
    ...identity, assignment: stage.plan.assignment, patch, sha256: stage.capture.sha256,
  })
  expect(snapshot).toMatchObject({
    schemaVersion: 1, assignment: stage.plan.assignment, criteria: stage.plan.criteria,
    objectiveID: stage.plan.runID, objectiveRevision: stage.plan.objectiveRevision, turnID: stage.plan.turnID,
    repository: pilot.repository, branch: stage.plan.branch, base: pilot.expectedBaseCommit,
  })
  await expect(runInDurableObject(conversation(key), (_, ctx) => ctx.abort())).rejects.toThrow(/abort/i)
  const source = await readApprovedRepositorySource(env, identity)
  expect(source).toMatchObject({ snapshot, historical: false })
  expect(source.patch).toEqual(patch)
  // Pin the independent assignment before the runtime returns a signed outcome.
  const review = {
    witness: witness(snapshot, stage.checker, stage.publicKey), revision: stage.plan.objectiveRevision,
    criteria: stage.plan.criteria, reviewer: "fixture-independent-verifier", executor: agent.agentID,
  }
  const proof = await exchange<Proof & { selection?: Selection }>({ sign: {
    snapshot: source.snapshot, patch: encodePatch(source.patch), historical: source.historical,
  } })
  const completed = completedTurn(mode)
  if (joinedTurn(mode)) expect(proof.selection).toMatchObject({ operationID: turnID + ":patch_contract" })
  expect(proof).toMatchObject({
    requests: 3, edits: 1, restarted: true, completed, checker: stage.checker,
    check: {
      assignment: stage.plan.assignment, criteria: stage.plan.criteria, checker: stage.checker,
      completed, pass: mode !== "failed", workspace: proof.workspace, patch: proof.patch, tree: proof.tree,
    },
  })
  expect(proof).toMatchObject({ tree: snapshot.tree, workspace: snapshot.workspace, patch: snapshot.patch })
  const replay: Replay = {
    token: stage.token, body: stage.body, approval: stage.approval,
    proof, preRecovery: stage.preRecovery, preBudget: stage.preBudget,
  }
  const { resultDigest, hold } = await runInDurableObject(conversation(key), async (_, ctx) => {
    const host = granted.host(ctx.storage)
    const store = new ConversationStore(ctx.storage)
    const context = { host, store, granted }
    await inspect(context, replay, mode)
    const saved = await persist(context, replay.proof, identity, proof.selection)
    if (completed) return { resultDigest: saved, hold: undefined }
    if (mode === "unknown") {
      // Ordinary Work failure can close while the last inference is still unpriced.
      await store.settleTurnRecord(turnID, true)
      await store.patch({ phase: "idle" })
      const status = await turnStatusReceipt(store, turnID)
      expect(await status.json()).toMatchObject({ turn: { state: "failed", accounting: { state: "unknown" } } })
    }
    expect((await repositoryBrokerRequest(host, request(replay.token, replay.body))).status).toBe(403)
    expect(fetch).toHaveBeenCalledTimes(scenarios[mode].sends)
    return { resultDigest: saved, hold: (await readSession(host)).calls.at(-1)?.hold }
  })
  const selection = { review, verifier: stage.verifier, expected: review.witness, approval: stage.plan.approvalSHA256 }
  return { key, turnID, identity, resultDigest, hold, selection, goal: granted.goal }
}

async function removeOnlyEncryptedPatch({ key, identity, selection }: Awaited<ReturnType<typeof perform>>) {
  const read = () => reader().storageFor(key).get<{ blob: { key: string } }>("repository-source:v1:" + selection.approval)
  const original = await read()
  if (!original) throw new Error("Missing source record")
  const blob = original.blob.key
  expect((await env.CHECKPOINTS.head(blob))?.customMetadata?.encrypted).toBe("1")
  await readApprovedRepositorySource(env, identity)
  await env.CHECKPOINTS.delete(blob)
  expect(await env.CHECKPOINTS.head(blob)).toBeNull()
  await expect(readApprovedRepositorySource(env, identity)).rejects.toThrow(denied)
  expect(await digest(await read())).toBe(await digest(original))
}

function assertRetained<T>(value: T | undefined): asserts value is T {
  if (!value) throw new Error("Missing retained evidence")
}

async function inspectAfterRestart(run: Awaited<ReturnType<typeof perform>>, mode: Mode, captured?: Uint8Array) {
  const { key, identity, selection } = run
  const subject = await digest(["objective-owner-v1", agent.tenantID, agent.agentID, identity.userID])
  const scope = await digest([agent.tenantID, agent.agentID, subject, key])
  const head = await runInDurableObject(settings(), (_, { storage }) =>
    storage.get<{ agentID: string }>("objective-record:v1:" + subject + ":" + identity.objectiveID + ":"))
  await runInDurableObject(conversation(key), async (_, { storage }) => {
    const [pin, check, seal, source, admission] = await Promise.all([
      storage.get<{ criteria: string }>("repository-check-pin:v1"), storage.get<{ patch: string }>("repository-check-proof:v1"),
      storage.get<Record<string, unknown>>("repository-result:v1"), storage.get<{ snapshot: unknown }>("repository-source:v1:" + selection.approval),
      storage.get("repository-admission:v1"),
    ])
    const rows = { pin, check, seal, source, head, admission }
    const { verifier } = selection
    const report = await inspectCoding(rows, selection.expected, scope, verifier)
    expect(report).toMatchObject({
      revision: 1, historicalRevision: false, approval: "claimed creator-owner binding",
      effect: "historical signed patch observation", currentByteAvailability: "unknown",
      check: mode === "failed" ? "failed" : "passed", completionClaim: completedTurn(mode),
      reportedUsage: mode === "unknown" ? "unknown" : "priced", accepted: false, grantsAuthority: false,
      director: "unknown", authorizer: "unknown", executor: "unknown", acceptor: "unknown",
    })
    expect(JSON.stringify(report)).not.toMatch(/[\da-f]{40}|signature|credential|fixture-only-|contract\.json/)
    if (captured) {
      assertRetained(pin)
      assertRetained(check)
      assertRetained(head)
      const decide = codingReview({ ...selection.review, scope, verifier }, () => "fixture-independent-verifier")
      const decision = await decide({ rows: { ...rows, pin, check, head }, captured })
      expect(decision).toMatchObject({
        verdict: mode === "complete" ? "accept" : "refuse", patch: check.patch,
        reportedUsage: mode === "unknown" ? "unknown" : "priced", grantsAuthority: false,
      })
    }
    if (mode !== "complete") return
    const metadata = { source: { snapshot: source?.snapshot } }
    expect(await inspectCoding({ ...rows, ...metadata }, selection.expected, scope, verifier)).toEqual(report)
    await expect(inspectCoding(rows, selection.expected, "foreign", verifier)).rejects.toThrow("scope")
    const altered = { ...check, signature: "0".repeat(128) }
    const forged = { ...seal, checkSHA256: await digest(altered) }
    for (const change of [{ source: undefined }, { seal: { ...seal, objectiveRevision: 2 } }, { check: altered, seal: forged }]) {
      await expect(inspectCoding({ ...rows, ...change }, selection.expected, scope, verifier)).rejects.toThrow()
    }
    await expect(inspectCoding(rows, "unrelated", scope, verifier)).rejects.toThrow()
  })
}

for (const mode of Object.keys(scenarios) as Mode[]) it("joins OpenCode to broker accounting " + mode, async () => {
  try {
    // Drop the session, grant, proof and observed bytes. Only the original owner
    // and objective are supplied to the reader after both stores restart.
    const run = await perform(mode)
    const { key, turnID, identity, resultDigest, hold } = run
    const issue = vi.spyOn(broker, "prepareRepositoryBroker")
    const approve = vi.spyOn(admission, "reviewRepository")
    const admit = vi.spyOn(admission, "admitRepository")
    const settingsCalls = vi.spyOn(Settings.prototype, "fetch").mockClear()
    const before = await snapshot(key)
    await expect(runInDurableObject(conversation(key), (_, ctx) => ctx.abort())).rejects.toThrow(/abort/i)
    await expect(runInDurableObject(settings(), (_, ctx) => ctx.abort())).rejects.toThrow(/abort/i)
    const later = joinedTurn(mode) ? await exchange<string>({ advance: true }) : undefined
    const cold = await readApprovedRepositoryResult(env, identity)
    expect(await digest(cold)).toBe(resultDigest)
    expect(await readApprovedRepositoryResult(env, identity)).toEqual(cold)
    if (completedTurn(mode)) expect(await recoverRepository(reader(), identity)).toMatchObject({ turnID, state: "closed" })
    assertResult(mode, cold)
    const captured = later === undefined ? undefined : await verifyJoined(identity, cold, later)
    if (completedTurn(mode)) {
      await removeOnlyEncryptedPatch(run)
      await expect(readSelection(identity)).rejects.toThrow(denied)
    }
    await inspectAfterRestart(run, mode, captured)
    expect(await snapshot(key)).toEqual(before)
    if (mode === "unknown") {
      if (!hold) throw new Error("Missing uncertain hold")
      const res = await settings().fetch("https://settings/usage/release", { method: "POST", body: JSON.stringify(hold) })
      expect(res.ok).toBe(true)
      const releasedSnapshot = await snapshot(key)
      expect(releasedSnapshot[1]).toBe(before[1])
      const released = await readApprovedRepositoryResult(env, identity)
      expect(await readApprovedRepositoryResult(env, identity)).toEqual(released)
      expect(released).toEqual({ ...cold, heldUSD: 0 })
      expect(released).toMatchObject({ status: "unsettled", costUSD: null, accepted: false })
      expect((await readSelection(identity)).head).toBe(later)
      expect(await snapshot(key)).toEqual(releasedSnapshot)
      const { write, store } = run.goal
      await expect(readSelection(identity, async () => {
        expect((await store({ write: { ...write, expectedRevision: 1, spendCeilingUSD: 0.9 } })).status).toBe(200)
      })).rejects.toThrow(denied)
      await expect(readSelection(identity)).rejects.toThrow(denied)
      expect(await readApprovedRepositoryResult(env, identity)).toEqual({ ...released, historical: true })
    }
    expect(issue).not.toHaveBeenCalled()
    expect(approve).not.toHaveBeenCalled()
    expect(admit).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledTimes(scenarios[mode].sends)
    const posts = settingsCalls.mock.calls.filter(([request]) => request.method === "POST")
      .map(([request]) => new URL(request.url).pathname)
    expect(posts).toContain("/repository-result-ledger")
    expect(posts.filter(path => path.startsWith("/usage"))).toEqual(mode === "unknown" ? ["/usage/release"] : [])
  } finally {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
}, 55_000)

function assertResult(mode: Mode, result: Awaited<ReturnType<typeof recoverRepositoryResult>>) {
  const { charged } = scenarios[mode]
  expect(result.knownUSD).toBeCloseTo(charged * 0.00002, 10)
  expect(result).toMatchObject({
    settledCalls: charged, heldUSD: mode === "unknown" ? 0.266 : 0,
    costUSD: mode === "unknown" ? null : result.knownUSD,
    accepted: false, historical: false, check: mode === "failed" ? "failed" : "passed",
    execution: completedTurn(mode) ? "completed" : "interrupted",
    cancellation: mode === "late" || mode === "stop" ? "requested" : "none",
    status: mode === "complete" ? "verified-local" : mode === "failed" ? "failed" : mode === "unknown" ? "unsettled" : "interrupted",
  })
}

type Context = { host: RepositoryHost; store: ConversationStore; granted: Awaited<ReturnType<typeof grant>> }

async function rejectInvalidEvidence({ host, store, granted }: Context,
  spend: Awaited<ReturnType<typeof repositorySpend>>, proof: Proof) {
  const { current, record } = granted
  const plan = await reviewPlan(host, store, record)
  if (!plan || !proof.check) throw new Error("Missing check")
  const { check } = proof
  const changed = "0".repeat(64)
  const changedTree = "0".repeat(40)
  for (const delta of [{ assignment: changed }, { criteria: changed }, { checker: changed }, { tree: changedTree }]) {
    expect(verdict(plan, spend, { ...proof, check: { ...check, ...delta } })).toBe("stale")
  }
  for (const delta of [{ patch: changed }, { workspace: changed }, { tree: changedTree }]) {
    expect(verdict(plan, spend, { ...proof, ...delta })).toBe("stale")
  }
  for (const key of ["checker", "workspace", "patch", "tree"]) {
    const missing = structuredClone({ ...proof, check })
    Reflect.deleteProperty(missing, key)
    Reflect.deleteProperty(missing.check, key)
    expect(verdict(plan, spend, missing)).toBe("unverified")
    const malformed = { ...proof, [key]: "invalid", check: { ...check, [key]: "invalid" } }
    expect(verdict(plan, spend, malformed)).toBe("unverified")
  }
  expect(verdict(plan, spend, { ...proof, check: undefined })).toBe("unverified")
  expect(verdict(plan, spend, { ...proof, check: { ...check, pass: false } })).toBe("failed")
  expect(verdict(plan, spend, { ...proof, completed: false })).toBe("interrupted")
  expect(verdict(plan, spend, { ...proof, check: { ...check, completed: false } })).toBe("unverified")
  expect(verdict(plan, { ...spend, stop: "requested" }, proof)).toBe("interrupted")
  expect(verdict(plan, { ...spend, turnID: "other" }, proof)).toBe("unbound")
  for (const delta of [{ ledgerConfirmed: false }, { costUSD: null }, { unconfirmedReservationUSD: 0.266 }]) {
    expect(verdict(plan, { ...spend, ...delta }, proof)).toBe("unsettled")
  }
  const first = spend.attempts[0]
  if (!first) throw new Error("Missing reservation")
  const duplicate = spend.attempts.map(() => first)
  expect(verdict(plan, { ...spend, attempts: duplicate }, proof)).toBe("unsettled")
  for (const delta of [{ goal: "New goal" }, { acceptanceCriteria: "New criterion" }]) {
    const workOrder = { ...record.current.workOrder, ...delta }
    const changedRecord = { ...record, current: { ...record.current, workOrder } }
    expect(verdict(await reviewPlan(host, store, changedRecord), spend, proof)).toBe("unbound")
  }
  const repository = { ...current.repository, bindingID: crypto.randomUUID() }
  const moved = { ...host, current: async () => ({ ...current, repository }) }
  expect(verdict(await reviewPlan(moved, store, record), spend, proof)).toBe("unbound")
}
