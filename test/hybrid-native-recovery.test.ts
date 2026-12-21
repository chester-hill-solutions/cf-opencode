import type { ConversationWorkspaceCheckDispatcher } from "../src/conversation/workspace-check-dispatcher"
import { collectorLoss, checkerImage, checkerFiles, timeoutCheck, ambiguousStopCheck, checkCompletion, workCollector, verifyWorkFence, verifyWorkReceipt } from "./helpers/work-check-receipt"
import { workspace, type Workspace } from "./helpers/hybrid-workspace"
import type { Conversation } from "../src/conversation"
import { TurnNativeChecks } from "../src/conversation/turn-native-check"
import { parseWorkspaceCheckCollectorClaim } from "../src/workspace-check-dispatch"
import { nativeCheckTools, nativeWriterTools } from "../src/conversation/native-check-tools"
import { scopedProgram } from "../runtime/opencode/scoped-program"
import { increment, original } from "../bench/hybrid/compat/count"
import { Buffer } from "node:buffer"
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test"
import { expect, it } from "vitest"
import { registeredTools } from "../bench/hybrid/harness/scoped-tool-fixture"
import { createWorkspaceToolsPlugin, workspaceToolNames } from "../src/conversation/workspace-file-tools"
import { exportWorkspaceObjects, readWorkspaceCheckpoint, restoreWorkspaceObjects, type WorkspaceCheckpoint } from "../bench/hybrid/storage/backup.mjs"
import type { WorkspaceReview } from "../src/workspace-review"
import { matchesReviewHead } from "../src/conversation/workspace-review-selection"
import { workspacePhase } from "../bench/hybrid/storage/workspace-api.mjs"
import { applyWorkspaceEdits, readWorkspaceHead, readWorkspaceRevision } from "../runtime/stow/workspace.mjs"
import { OperatorNativeCheckGrants, OPERATOR_NATIVE_CHECK_SCOPE } from "../src/conversation/native-check-grants"
import { NativeExecutionUsage } from "../src/conversation/native-execution-usage"
import { NATIVE_CHECK_WRITE_SCOPE } from "../src/conversation/requests"
import { StowNativeWriterHost } from "../src/conversation/stow-native-writer"
import { TurnNativeWriter } from "../src/conversation/turn-native-writer"
import { matchesWorkspaceCheckTurnOwner, type ConversationWorkspaceChecks } from "../src/conversation/workspace-checks"
import { ConversationStore } from "../src/state"
import { workspaceObjects } from "./helpers/hybrid-object-store"
import { StowWorkspaceCheckSource } from "../src/stow-workspace-check-source"
import { newTurn, turnDigest } from "../src/turns"
import { verifyWorkspaceCheckSnapshot } from "../src/workspace-check-snapshot"
import { nativeWriterEditsSHA256, type NormalizedNativeWriterEdit } from "../src/native-writer-edits"

const call = { sessionID: "ses_hybrid", messageID: "msg_1", callID: "call1" }
const claimNonce = "abcdefghijklmnopqrstuvwx12345678"
const machine = { schemaVersion: 1, profile: "offline-qemu-arm64-v1", accelerator: "hvf",
  imageID: "sha256:" + "2".repeat(64), identityHash: "2".repeat(64) }
const measured = { state: "measured", starts: 1, activeMs: 1000, costUSD: null }

function connect(storage: DurableObjectStorage, fixture: Workspace, losePublicationReply = false,
  delayed?: Array<() => Promise<unknown>>) {
  const { api, conversationID, collectorID, source, operations } = fixture
  const store = new ConversationStore(storage), usage = new NativeExecutionUsage(storage)
  const grants = new OperatorNativeCheckGrants({ storage, store, source, conversationID, writeAvailable: true,
    checks: { async assertTurnOwner(owner, binding) {
      if (!binding || !matchesWorkspaceCheckTurnOwner(await store.get(), owner, binding)) throw new Error("Wrong turn owner")
    } } })
  const host = new StowNativeWriterHost({ storage, collectorID, machineIdentityHash: machine.identityHash,
    snapshot: source.snapshot.bind(source),
    async post(name, payload) {
      operations.push(name)
      if (name !== "workspace-try-native-writer" && name !== "workspace-inspect-native-writer" &&
        name !== "workspace-publish-native-edits" && name !== "workspace-abort-native-writer") throw new Error("Unexpected phase")
      if (delayed && name === "workspace-publish-native-edits") {
        delayed.push(() => workspacePhase(api, name, payload))
        throw new Error("Publication still in flight")
      }
      const result = await workspacePhase(api, name, payload)
      if (name === "workspace-publish-native-edits" && losePublicationReply) throw new Error("Lost publication reply")
      return result
    },
  })
  const writer = new TurnNativeWriter({ storage, store, host, source, grants, usage, admission: task => task(),
    config: () => ({ imageID: machine.imageID, timeoutMs: 60000 }) })
  host.connect(writer)
  return { store, grants, writer, host, usage }
}

async function activate(fixture: Workspace, { store, grants }: ReturnType<typeof connect>, paths?: string[]) {
  const grant = paths ? { scope: NATIVE_CHECK_WRITE_SCOPE, paths } : OPERATOR_NATIVE_CHECK_SCOPE
  const digest = await turnDigest({ text: "produce result", delivery: "queue", nativeCheckGrant: grant })
  const turn = newTurn({ state: "accepted", delivery: "queue", digest })
  const turnID = turn.id, reservationID = crypto.randomUUID(), sessionID = call.sessionID
  const { repository, baseBranch, workingBranch, bindingID } = fixture.binding
  await store.selectWorkspaceRepository({ repository, baseBranch, workingBranch }, bindingID)
  expect(await store.acknowledgeWorkspaceRepository(fixture.binding)).toBe(true)
  await store.patch({ phase: "idle", turnID, turns: [turn],
    turnKeys: { admission: { turnID, digest, at: Date.now() } } })
  await grants.reserveAdmission(turnID, "admission", grant)
  await store.patch({ phase: "running", sessionID, budgetReservation: { reservationID, dispatched: true },
    turns: [{ ...turn, state: "dispatched", reservationID, sessionID }] })
  return { turnID, operationID: reservationID }
}

async function admit(fixture: Workspace, ports: ReturnType<typeof connect>, paths = ["result.bin"]) {
  const { turnID, operationID: reservationID } = await activate(fixture, ports, paths)
  const queued = await ports.writer.start(fixture.inputRevision, call)
  expect(queued).toMatchObject({ status: "queued", inputRevision: fixture.inputRevision })
  return { requestID: queued.requestID, turnID, operationID: reservationID }
}

type Bundle = NonNullable<Awaited<ReturnType<StowNativeWriterHost["claim"]>>["bundle"]>

// Only the private collector is simulated. No native VM, interpreter or provider is started.
function receipt({ job, reservation, owner }: Bundle, edits: NormalizedNativeWriterEdit[] = [
  { path: "result.bin", data: Uint8Array.of(0, 255), executable: false },
]) {
  const { jobID, expectedRevision, candidateRevisionID, fence } = owner
  const verifiedStopEvidence = { jobID, expectedRevision, candidateRevisionID, fence, verified: true, vmStarted: true,
    qemuStopped: true, cleanupConfirmed: true, identitySHA256: "4".repeat(64) }
  const facts = { identity: machine, inputTree: job.treeOID, snapshotSHA256: job.snapshotSHA256,
    startedAt: "2026-12-02T12:00:00.000Z", stoppedAt: "2026-12-02T12:00:01.000Z" }
  const editsSHA256 = nativeWriterEditsSHA256(edits)
  return { status: "publish", facts, publication: { ...reservation, fence, verifiedStopEvidence, edits: edits.map(edit => "data" in edit ? { ...edit, data: [...edit.data] } : edit), editsSHA256 } }
}

async function claim(fixture: Workspace, ports: ReturnType<typeof connect>, paths = ["result.bin"]) {
  const { requestID, turnID, operationID } = await admit(fixture, ports, paths)
  const { collectorID, binding, inputRevision, source } = fixture
  const { host, usage } = ports
  const { bundle, replayed } = await host.claim(requestID, machine, collectorID, claimNonce)
  if (!bundle || replayed) throw new Error("Expected initial handoff")
  const expected = await verifyWorkspaceCheckSnapshot(await source.snapshot(inputRevision, binding))
  expect(bundle.job).toMatchObject({ requestID, inputRevision, binding, paths,
    request: { argv: ["bun", "test"], commitOID: expected.commit }, treeOID: expected.tree, snapshotSHA256: expected.snapshotSHA256,
    owner: { turnID, operationID, sessionID: call.sessionID, revisionID: inputRevision } })
  expect(await usage.get(turnID)).toMatchObject({ state: "pending" })
  return bundle
}

const rival = { path: "result.bin", text: "other edit 🛶\r\n", executable: true }

// The native job owns the fence while the second editor stages the same path.
// Use the actual scoped tools so a retained object alone cannot pass this test.
async function editor(fixture: Workspace, stub: DurableObjectStub, operationID: string) {
  const { api } = fixture
  const tools = await registeredTools(createWorkspaceToolsPlugin({
    ledger: { transaction: callback => runInDurableObject(stub, (_, ctx) => ctx.storage.transaction(callback)) },
    operationID: async () => operationID, readPaths: [rival.path], writePaths: [rival.path],
    workspace: { async fetch(request) {
      const phase = new URL(request.url).pathname.slice(1)
      const body = await request.json<Record<string, unknown>>()
      if (phase === "workspace-inspect") {
        const before = fixture.writes()
        return Response.json(await workspacePhase({ ...api, writeCount: () => fixture.writes() - before }, phase, body))
      }
      if (phase !== "workspace-edit" && phase !== "workspace-file") throw new Error("Unexpected editor phase")
      return Response.json(await workspacePhase(api, phase, body))
    } },
  }))
  return invokeTool(tools)
}

function invokeTool(tools: Awaited<ReturnType<typeof registeredTools>>) {
  return async (name: string, input: unknown, sessionID = call.sessionID) => {
    const tool = tools.get(name)
    if (!tool) throw new Error("Missing workspace tool")
    const response = await tool.execute(input, { sessionID, messageID: call.messageID, id: name })
    return JSON.parse(response.content) as Record<string, unknown>
  }
}

async function nativeResult(host: StowNativeWriterHost, requestID: string) {
  return invokeTool(await registeredTools(host.tools()))("native_writer_result", { requestID })
}

async function nativeInspect(host: StowNativeWriterHost, requestID: string, sessionID = call.sessionID) {
  return invokeTool(await registeredTools(host.tools()))("native_writer_inspect", { requestID }, sessionID)
}

async function reviewAt({ source, binding }: Pick<Workspace, "source" | "binding">, revisionID: string) {
  const stub = env.CONVERSATION.getByName(crypto.randomUUID())
  const review = await runInDurableObject(stub, async (instance, state) => {
    const store = new ConversationStore(state.storage)
    const { repository, baseBranch, workingBranch, bindingID } = binding
    await store.selectWorkspaceRepository({ repository, baseBranch, workingBranch }, bindingID)
    expect(await store.acknowledgeWorkspaceRepository(binding)).toBe(true)
    const { workspaceChecks: checks } = instance as unknown as { workspaceChecks: { options: { embeddedSource?: StowWorkspaceCheckSource } } }
    checks.options.embeddedSource = source
    const response = await instance.fetch(new Request("https://conversation/workspace/review"))
    expect(response.status).toBe(200)
    return response.json<WorkspaceReview>()
  })
  const { commit, tree } = await source.snapshot(revisionID, binding)
  expect(review.head).toMatchObject({ commit, tree })
  expect(review.repository?.bindingID).toBe(binding.bindingID)
  // A successful writer receipt is not an independent check on the output.
  expect(review.checks).toEqual([])
  return review.head
}

async function restoreWinner(fixture: Workspace, checkpoint: WorkspaceCheckpoint, excluded: string[]) {
  const winner = checkpoint.revisionID
  const snapshot = await exportWorkspaceObjects(fixture.api, winner, fixture.conversationID)
  const prefix = `restore-test/${crypto.randomUUID()}/`
  const destination = workspaceObjects(prefix)
  await restoreWorkspaceObjects({
    ...destination,
    async create() { expect((await env.CHECKPOINTS.list({ prefix })).objects).toHaveLength(0) },
    async list() {
      const page = await env.CHECKPOINTS.list({ prefix })
      return { keys: page.objects.map(row => row.key.slice(prefix.length)), truncated: page.truncated }
    },
  }, JSON.parse(JSON.stringify(snapshot)), checkpoint)
  expect(await readWorkspaceHead(destination)).toEqual({ revisionID: winner })
  for (const id of excluded) await expect(readWorkspaceRevision(destination, id)).rejects.toMatchObject({ status: 404 })
  const source = fixture.checkSource(destination)
  const head = await reviewAt({ source, binding: fixture.binding }, winner)
  const restored = await verifyWorkspaceCheckSnapshot(await source.snapshot(winner, fixture.binding))
  expect(head).toMatchObject({ commit: restored.commit, tree: restored.tree })
  return restored
}

async function checkSelection({ source, binding }: Workspace, winner: string, loser: string) {
  const head = await reviewAt({ source, binding }, winner)
  const candidate = await verifyWorkspaceCheckSnapshot(await source.snapshot(loser, binding))
  expect(candidate.files).toEqual([
    { path: "input.txt", mode: "100644", contentBase64: Buffer.from("edited").toString("base64") },
    { path: rival.path, mode: "100755", contentBase64: Buffer.from(rival.text).toString("base64") },
  ])
  expect(matchesReviewHead(head, { base: binding.baseCommit, ...candidate })).toBe(false)
  const published = await verifyWorkspaceCheckSnapshot(await source.snapshot(winner, binding))
  expect(matchesReviewHead(head, { base: binding.baseCommit, ...published })).toBe(true)
  return published
}

it("retains the competing edit and recovers one native publication after lost acknowledgement and a newer head", async () => {
  const fixture = await workspace()
  const { conversationID, api, collectorID, operations, inputRevision } = fixture
  const stub = env.CONVERSATION.getByName(conversationID)
  const bundle = await runInDurableObject(stub, async (_, runtime) => claim(fixture, connect(runtime.storage, fixture)))
  const { job: { requestID, owner, candidateRevision } } = bundle
  const edit = await editor(fixture, stub, owner.operationID)
  const queued = await edit(workspaceToolNames.edit, { expectedRevision: inputRevision, edits: [rival] })
  expect(queued).toMatchObject({ status: "queued", parentRevision: inputRevision, headRevision: inputRevision })
  const loser = queued.candidateRevision
  if (typeof loser !== "string") throw new Error("Missing competing candidate")
  expect(await readWorkspaceHead(api)).toEqual({ revisionID: inputRevision })
  await evictDurableObject(stub)
  await runInDurableObject(stub, async (_, runtime) => {
    const { host, writer, usage } = connect(runtime.storage, fixture, true)
    expect(await host.claim(requestID, machine, collectorID, claimNonce)).toEqual({ claimed: true, replayed: true, bundle })
    await host.submitProof(requestID, claimNonce, receipt(bundle))
    expect(await usage.get(owner.turnID)).toEqual(measured)
    await expect(nativeInspect(host, requestID, "foreign_session")).rejects.toThrow("another operation")
    expect(await nativeResult(host, requestID)).toEqual({ status: "unknown", requestID, inputRevision })
    const beforeInspection = fixture.writes()
    const beforePhases = operations.length
    expect(await nativeInspect(host, requestID)).toEqual({ status: "unverified", candidateRevision, parentRevision: inputRevision,
      changes: [{ path: "result.bin", change: "added", bytes: 2 }], omitted: 0 })
    expect(fixture.writes()).toBe(beforeInspection)
    expect(operations).toHaveLength(beforePhases)
    expect(await writer.hasUnresolvedJob(requestID, owner)).toBe(true)
  })
  expect(await readWorkspaceHead(api)).toMatchObject({ revisionID: candidateRevision })
  const published = await checkSelection(fixture, candidateRevision, loser)
  const checkpoint = await readWorkspaceCheckpoint(api, fixture.conversationID)
  const later = crypto.randomUUID()
  expect(await applyWorkspaceEdits(api, candidateRevision, [{ path: "input.txt", data: "later" }], later)).toMatchObject({ status: "committed" })
  const before = fixture.writes()
  await evictDurableObject(stub)
  const inspect = await editor(fixture, stub, owner.operationID)
  expect(await inspect(workspaceToolNames.editResult, { candidateRevision: loser })).toEqual({
    status: "conflict", candidateRevision: loser, parentRevision: inputRevision, headRevision: later,
  })
  expect(await inspect(workspaceToolNames.read, { revisionID: loser, path: rival.path })).toEqual({ revisionID: loser, ...rival })
  await expect(exportWorkspaceObjects(api, loser)).rejects.toThrow("not reachable")
  const discarded = { status: "discarded", candidateRevision: loser, parentRevision: inputRevision, headRevision: later }
  expect(await inspect(workspaceToolNames.discard, { candidateRevision: loser })).toEqual(discarded)
  await evictDurableObject(stub)
  const resumed = await editor(fixture, stub, owner.operationID)
  expect(await resumed(workspaceToolNames.editResult, { candidateRevision: loser })).toEqual(discarded)
  await runInDurableObject(stub, async (_, runtime) => {
    const { host, writer, usage } = connect(runtime.storage, fixture)
    await expect(nativeInspect(host, requestID)).rejects.toThrow("superseded")
    const recovered = await writer.reconcile(requestID)
    expect(recovered).toEqual({ status: "published", inputRevision, requestID, publishedRevision: candidateRevision, nativeOutcome: "passed" })
    expect(await host.review(bundle.job)).toEqual({
      status: "published", inputRevision, selected: candidateRevision, base: fixture.binding.baseCommit,
      inputCommit: bundle.job.request.commitOID,
      commit: published.commit, tree: published.tree, allowedPaths: ["result.bin"],
      edits: [{ path: "result.bin", data: Uint8Array.of(0, 255), executable: false }],
    })
    await expect(host.review({ ...bundle.job, paths: ["input.txt"] })).rejects.toThrow("unresolved")
    await expect(host.review({ ...bundle.job, candidateRevision: later })).rejects.toThrow("unresolved")
    expect(await nativeResult(host, requestID)).toEqual(recovered)
    expect(await writer.start(inputRevision, call)).toEqual(recovered)
    expect(await host.claim(requestID, machine, collectorID, claimNonce)).toEqual({ claimed: false })
    expect(await writer.hasUnresolvedJob(requestID, owner)).toBe(false)
    expect(await usage.get(owner.turnID)).toEqual(measured)
  })
  expect(operations).toEqual(["workspace-try-native-writer", "workspace-publish-native-edits", "workspace-inspect-native-writer"])
  expect(await readWorkspaceHead(api)).toMatchObject({ revisionID: later })
  const head = await reviewAt(fixture, later)
  expect(matchesReviewHead(head, { base: fixture.binding.baseCommit, ...published })).toBe(false)
  const restored = await restoreWinner(fixture, checkpoint, [loser, later])
  expect(restored.canonicalJSON).toBe(published.canonicalJSON)
  expect(restored.snapshotSHA256).toBe(published.snapshotSHA256)
  expect(fixture.writes()).toBe(before)
  const result = { path: "result.bin", data: Uint8Array.of(0, 255), executable: false }
  const input = (value: string) => ({ path: "input.txt", data: new TextEncoder().encode(value) })
  expect((await readWorkspaceRevision(api, inputRevision)).files).toMatchObject([input("edited")])
  expect(await readWorkspaceRevision(api, candidateRevision)).toMatchObject({ parentRevision: inputRevision, files: [input("edited"), result] })
  expect(await readWorkspaceRevision(api, later)).toMatchObject({ parentRevision: candidateRevision, files: [input("later"), result] })
})

it("returns a failed check without a published revision, including after eviction", async () => {
  const fixture = await workspace()
  const { api, conversationID, operations, inputRevision } = fixture
  const stub = env.CONVERSATION.getByName(conversationID)
  const before = await fixture.source.head(fixture.binding)
  const bundle = await runInDurableObject(stub, async (_, runtime) => {
    const ports = connect(runtime.storage, fixture)
    const issued = await claim(fixture, ports)
    const { facts, publication } = receipt(issued)
    const failure = { ...issued.reservation, fence: issued.owner.fence, outcome: "failed",
      verifiedStopEvidence: publication.verifiedStopEvidence }
    await ports.host.submitProof(issued.job.requestID, claimNonce, { status: "failed", facts, failure, reason: "failed" })
    return issued
  })
  const { requestID, owner } = bundle.job
  const failed = { requestID, inputRevision, status: "finished", nativeOutcome: "failed" }
  await evictDurableObject(stub)
  await runInDurableObject(stub, async (_, runtime) => {
    const { host, usage } = connect(runtime.storage, fixture)
    await expect(host.submitProof(requestID, claimNonce, receipt(bundle))).rejects.toThrow("completion changed")
    expect(await nativeResult(host, requestID)).toEqual(failed)
    expect(await usage.get(owner.turnID)).toEqual(measured)
  })
  await evictDurableObject(stub)
  await runInDurableObject(stub, async (_, runtime) => {
    const { host, writer } = connect(runtime.storage, fixture)
    expect(await writer.reconcile(requestID)).toEqual(failed)
    await expect(host.review(bundle.job)).rejects.toThrow("unresolved")
  })
  expect(operations).toEqual(["workspace-try-native-writer", "workspace-abort-native-writer"])
  expect(await fixture.source.head(fixture.binding)).toEqual(before)
  await expect(readWorkspaceRevision(api, bundle.job.candidateRevision)).rejects.toMatchObject({ status: 404 })
})

it("reconstructs delete, rename-as-delete-plus-upsert, and mode-only changes after HEAD advances", async () => {
  const fixture = await workspace([
    { path: "old-name.txt", data: "renamed bytes\n" },
    { path: "chmod.txt", data: "same bytes\r\n" },
  ])
  const stub = env.CONVERSATION.getByName(fixture.conversationID)
  const paths = ["chmod.txt", "old-name.txt", "renamed.txt"]
  const bundle = await runInDurableObject(stub, async (_, runtime) => {
    const ports = connect(runtime.storage, fixture)
    const issued = await claim(fixture, ports, paths)
    const edits = [
      { path: "old-name.txt", delete: true as const },
      { path: "renamed.txt", data: new TextEncoder().encode("renamed bytes\n"), executable: false },
      // Content is unchanged; only the executable bit differs from the pinned parent.
      { path: "chmod.txt", data: new TextEncoder().encode("same bytes\r\n"), executable: true },
    ]
    await ports.host.submitProof(issued.job.requestID, claimNonce, receipt(issued, edits))
    expect(await ports.host.settle(issued.job, "publish")).toEqual({ status: "published", revisionID: issued.job.candidateRevision })
    const review = await ports.host.review(issued.job)
    expect(review.edits).toEqual(edits)
    return { issued, review }
  })
  const { issued, review } = bundle
  const candidate = issued.job.candidateRevision
  const later = crypto.randomUUID()
  expect(await applyWorkspaceEdits(fixture.api, candidate, [{ path: "later.txt", data: "newer revision" }], later))
    .toMatchObject({ status: "committed" })
  await evictDurableObject(stub)
  await runInDurableObject(stub, async (_, runtime) => {
    const recovered = await connect(runtime.storage, fixture).host.review(issued.job)
    expect(recovered).toEqual(review)
  })
  const selected = await verifyWorkspaceCheckSnapshot(await fixture.source.snapshot(candidate, fixture.binding))
  expect(selected.files).toEqual([
    { path: "chmod.txt", mode: "100755", contentBase64: Buffer.from("same bytes\r\n").toString("base64") },
    { path: "input.txt", mode: "100644", contentBase64: Buffer.from("edited").toString("base64") },
    { path: "renamed.txt", mode: "100644", contentBase64: Buffer.from("renamed bytes\n").toString("base64") },
  ])
  expect((await readWorkspaceHead(fixture.api)).revisionID).toBe(later)
})

it("refuses stale input before handoff and preserves the newer revision with zero native starts", async () => {
  const fixture = await workspace()
  const { conversationID, collectorID, api, operations, inputRevision } = fixture
  const later = crypto.randomUUID()
  await runInDurableObject(env.CONVERSATION.getByName(conversationID), async (_, runtime) => {
    const ports = connect(runtime.storage, fixture)
    const { requestID, turnID } = await admit(fixture, ports)
    const changed = await applyWorkspaceEdits(api, inputRevision, [{ path: "input.txt", data: "changed" }], later)
    expect(changed).toMatchObject({ status: "committed" })
    await expect(nativeInspect(ports.host, requestID)).rejects.toThrow("inspection unavailable")
    expect(await ports.host.claim(requestID, machine, collectorID, claimNonce)).toEqual({ claimed: false })
    const stale = { requestID, inputRevision, status: "finished", nativeOutcome: "stale" }
    expect(await ports.writer.reconcile(requestID)).toEqual(stale)
    expect(await nativeResult(ports.host, requestID)).toEqual(stale)
    expect(await ports.usage.get(turnID)).toEqual({ state: "not_started", starts: 0, activeMs: 0, costUSD: 0 })
  })
  expect(operations).toEqual(["workspace-try-native-writer"])
  expect(await readWorkspaceHead(api)).toMatchObject({ revisionID: later })
})

it.each(["before", "after"])("revocation %s stop proof blocks publication through native_writer_result and retains usage", async timing => {
  const fixture = await workspace()
  const { conversationID, collectorID, api, operations, inputRevision } = fixture
  const stub = env.CONVERSATION.getByName(conversationID)
  const bundle = await runInDurableObject(stub, async (_, runtime) => {
    const ports = connect(runtime.storage, fixture)
    const { host, writer, usage } = ports
    const issued = await claim(fixture, ports)
    const { requestID, owner } = issued.job
    await expect(writer.observe(requestID, "other_session")).rejects.toThrow("another operation")
    await expect(host.claim(requestID, machine, collectorID, crypto.randomUUID())).rejects.toThrow("another collector")
    const proof = receipt(issued)
    const { facts, publication } = proof
    const submit = (changed: unknown) => host.submitProof(requestID, claimNonce, changed)
    await expect(submit({ ...proof, facts: { ...facts, inputTree: "a".repeat(40) } })).rejects.toThrow("pinned input")
    await expect(submit({ ...proof, publication: { ...publication, fence: publication.fence + 1 } })).rejects.toThrow("another claim")
    await expect(submit({ ...proof, publication: { ...publication, verifiedStopEvidence: undefined } })).rejects.toThrow("stop proof")
    const edits = [{ path: "input.txt", data: [0], executable: false }]
    await expect(submit({ ...proof, publication: { ...publication, edits } })).rejects.toThrow("outside the workspace grant")
    expect(await usage.get(owner.turnID)).toMatchObject({ state: "pending" })
    expect(await readWorkspaceHead(api)).toMatchObject({ revisionID: inputRevision })
    expect(await host.markUnverified(requestID, claimNonce)).toBe(true)
    return issued
  })
  await evictDurableObject(stub)
  const { requestID, owner } = bundle.job
  await runInDurableObject(stub, async (_, runtime) => {
    const { writer, usage, host, grants } = connect(runtime.storage, fixture)
    expect(await writer.reconcile(requestID)).toMatchObject({ status: "unknown" })
    expect(await writer.hasUnresolvedJob(requestID, owner)).toBe(true)
    expect(await usage.get(owner.turnID)).toEqual({ state: "pending", starts: null, activeMs: null, costUSD: null })
    const competing = { jobID: crypto.randomUUID(), expectedRevision: inputRevision,
      candidateRevisionID: crypto.randomUUID(), intentSHA256: "1".repeat(64) }
    expect(await workspacePhase(api, "workspace-try-native-writer", competing)).toMatchObject({ status: "busy" })
    if (timing === "before") {
      expect(await grants.revoke(owner.turnID)).toBe(true)
      await expect(nativeInspect(host, requestID)).rejects.toThrow("no longer authorized")
      expect(await nativeResult(host, requestID)).toEqual({ status: "unknown", requestID, inputRevision })
      await expect(host.review(bundle.job)).rejects.toThrow("unresolved")
      expect(await writer.hasUnresolvedJob(requestID, owner)).toBe(true)
      expect(await usage.get(owner.turnID)).toMatchObject({ state: "pending", costUSD: null })
      expect(operations).toEqual(["workspace-try-native-writer"])
      expect(await readWorkspaceHead(api)).toMatchObject({ revisionID: inputRevision })
    }
    await host.submitProof(requestID, claimNonce, receipt(bundle))
    if (timing === "after") expect(await grants.revoke(owner.turnID)).toBe(true)
  })
  await evictDurableObject(stub)
  await runInDurableObject(stub, async (_, runtime) => {
    const { writer, usage, host } = connect(runtime.storage, fixture)
    const revoked = { status: "finished", nativeOutcome: "revoked", requestID, inputRevision }
    expect(await nativeResult(host, requestID)).toEqual(revoked)
    expect(await writer.reconcile(requestID)).toEqual(revoked)
    await expect(host.review(bundle.job)).rejects.toThrow("unresolved")
    expect(await writer.hasUnresolvedJob(requestID, owner)).toBe(false)
    expect(await usage.get(owner.turnID)).toEqual(measured)
  })
  expect(operations).toEqual(["workspace-try-native-writer", "workspace-abort-native-writer"])
  expect(await readWorkspaceHead(api)).toMatchObject({ revisionID: inputRevision })
  await expect(readWorkspaceRevision(api, bundle.job.candidateRevision)).rejects.toMatchObject({ status: 404 })
  const next = await applyWorkspaceEdits(api, inputRevision, [{ path: "other.txt", data: "released" }], crypto.randomUUID())
  expect(next).toMatchObject({ status: "committed" })
})

it("native_writer_result preserves a dispatched decision across revocation and a late original receipt", async () => {
  const fixture = await workspace()
  const stub = env.CONVERSATION.getByName(fixture.conversationID)
  const { api, inputRevision, operations } = fixture
  const delayed: Array<() => Promise<unknown>> = []
  const job = await runInDurableObject(stub, async (_, { storage }) => {
    const ports = connect(storage, fixture, false, delayed)
    const issued = await claim(fixture, ports)
    const { requestID, owner } = issued.job
    await ports.host.submitProof(requestID, claimNonce, receipt(issued))
    expect(await nativeResult(ports.host, requestID)).toEqual({ status: "unknown", inputRevision, requestID })
    expect(await ports.grants.revoke(owner.turnID)).toBe(true)
    return issued.job
  })
  await evictDurableObject(stub)
  const { requestID, owner, candidateRevision } = job
  await runInDurableObject(stub, async (_, { storage }) => {
    const { host, writer } = connect(storage, fixture)
    expect(await nativeResult(host, requestID)).toEqual({ status: "unknown", inputRevision, requestID })
    expect(await writer.hasUnresolvedJob(requestID, owner)).toBe(true)
    await expect(host.review(job)).rejects.toThrow("unresolved")
  })
  expect(await readWorkspaceHead(api)).toEqual({ revisionID: inputRevision })
  // Deliver only the already-issued request. The caller cannot send another.
  expect(delayed).toHaveLength(1)
  const deliver = delayed.pop()
  if (!deliver) throw new Error("Missing original publication")
  await deliver()
  await evictDurableObject(stub)
  const before = fixture.writes()
  await runInDurableObject(stub, async (_, { storage }) => {
    const { host, writer } = connect(storage, fixture)
    expect(await nativeResult(host, requestID)).toMatchObject({ status: "published", requestID, publishedRevision: candidateRevision })
    expect(await writer.hasUnresolvedJob(requestID, owner)).toBe(false)
  })
  expect(fixture.writes()).toBe(before)
  expect(operations).toEqual(["workspace-try-native-writer", "workspace-publish-native-edits",
    "workspace-inspect-native-writer", "workspace-inspect-native-writer"])
})

it("keeps interrupted publication read-only even when Stow still reports stopped", async () => {
  const fixture = await workspace()
  const stub = env.CONVERSATION.getByName(fixture.conversationID)
  const bundle = await runInDurableObject(stub, async (_, { storage }) => {
    const connected = connect(storage, fixture)
    const claimed = await claim(fixture, connected)
    await connected.host.submitProof(claimed.job.requestID, claimNonce, receipt(claimed))
    return claimed
  })
  const operations: string[] = []
  const interrupted = (storage: DurableObjectStorage) => {
    const host = new StowNativeWriterHost({
      storage, collectorID: fixture.collectorID, machineIdentityHash: machine.identityHash,
      snapshot: fixture.source.snapshot.bind(fixture.source),
      async post(name) {
        operations.push(name)
        if (name === "workspace-inspect-native-writer") return { status: "stopped" }
        throw new Error("Interrupted staging")
      },
    })
    host.connect(connect(storage, fixture).writer)
    return host
  }
  await runInDurableObject(stub, async (_, { storage }) => {
    await expect(interrupted(storage).settle(bundle.job, "publish")).rejects.toThrow("Interrupted staging")
  })
  await evictDurableObject(stub)
  await runInDurableObject(stub, async (_, { storage }) => {
    const host = interrupted(storage)
    expect(await host.settle(bundle.job, "publish")).toEqual({ status: "unknown" })
    expect(await host.settle(bundle.job, "discard")).toEqual({ status: "unknown" })
    await expect(host.review(bundle.job)).rejects.toThrow("unresolved")
  })
  expect(operations).toEqual(["workspace-publish-native-edits", "workspace-inspect-native-writer", "workspace-inspect-native-writer"])
  expect(await readWorkspaceHead(fixture.api)).toEqual({ revisionID: fixture.inputRevision })
})

it("native_writer_inspect inspects staged changes without replay and hides them after revocation", async () => {
  const fixture = await workspace()
  const { api, inputRevision, operations } = fixture
  const stub = env.CONVERSATION.getByName(fixture.conversationID)
  const job = await runInDurableObject(stub, async (_, { storage }) => {
    const ports = connect(storage, fixture)
    const issued = await claim(fixture, ports)
    const { job } = issued
    await ports.host.submitProof(job.requestID, claimNonce, receipt(issued))
    const put = api.put
    api.put = async (...args) => {
      const stored = await put(...args)
      if (args[0] === "workspace/revisions/" + job.candidateRevision) throw new Error("Lost staging reply")
      return stored
    }
    try { expect(await ports.writer.reconcile(job.requestID)).toEqual({ status: "unknown", requestID: job.requestID, inputRevision }) }
    finally { api.put = put }
    return job
  })
  await evictDurableObject(stub)
  const { requestID, candidateRevision, owner } = job
  const before = fixture.writes()
  await runInDurableObject(stub, async (_, { storage }) => {
    const { host, writer, grants } = connect(storage, fixture)
    const beforePhases = operations.length
    expect(await nativeInspect(host, requestID)).toEqual({
      status: "unverified", candidateRevision, parentRevision: inputRevision,
      changes: [{ path: "result.bin", change: "added", bytes: 2 }], omitted: 0,
    })
    // Lose the grant during the asynchronous proof read, before delivery.
    const inspect = host.inspect.bind(host)
    host.inspect = async job => {
      const summary = await inspect(job)
      expect(await grants.revoke(owner.turnID)).toBe(true)
      return summary
    }
    await expect(nativeInspect(host, requestID)).rejects.toThrow("no longer authorized")
    await expect(nativeInspect(host, requestID)).rejects.toThrow("no longer authorized")
    expect(operations).toHaveLength(beforePhases)
    expect(await writer.hasUnresolvedJob(requestID, owner)).toBe(true)
    await expect(host.review(job)).rejects.toThrow("unresolved")
  })
  expect(await readWorkspaceHead(api)).toEqual({ revisionID: inputRevision })
  expect(fixture.writes()).toBe(before)
  expect(operations).toEqual([
    "workspace-try-native-writer", "workspace-publish-native-edits",
  ])
})

it("Code Mode recovers one native writer after lost enqueue acknowledgement and fences its late proof", async () => {
  const fixture = await workspace([{ path: "task.json", data: original }])
  const { conversationID, inputRevision, collectorID } = fixture
  const stub = env.CONVERSATION.getByName(conversationID)
  const ownerID = await runInDurableObject(stub, async (_, { storage }) =>
    activate(fixture, connect(storage, fixture), ["result.bin"]))
  const tools = await registeredTools(nativeWriterTools(() => ({
    start: (revisionID, identity) => runInDurableObject(stub, async (_, { storage }) => {
      const { host, writer } = connect(storage, fixture)
      const start = host.start.bind(host)
      host.start = async job => {
        await start(job)
        throw new Error("Lost durable enqueue acknowledgement")
      }
      return writer.start(revisionID, identity)
    }),
    async wait() { throw new Error("No automatic retry") },
  })), createWorkspaceToolsPlugin({
    ledger: { transaction: callback => runInDurableObject(stub, (_, ctx) => ctx.storage.transaction(callback)) },
    operationID: async () => ownerID.operationID, readPaths: ["task.json"], writePaths: [],
    workspace: { async fetch(request) {
      if (new URL(request.url).pathname !== "/workspace-file") throw new Error("Only the count read is expected")
      return Response.json(await workspacePhase(fixture.api, "workspace-file", await request.json()))
    } },
  }))
  const code = `const source = JSON.parse(await tools.workspace_read_file({revisionID:"${inputRevision}",path:"task.json"}));
    const job = JSON.parse(await tools.native_writer_start({revisionID:source.revisionID}));
    return {count: JSON.parse(source.text).count + 1, job};`
  const { value, calls } = await scopedProgram(code, tools, call)
  expect(value).toMatchObject({ count: increment(41), job: { status: "unknown", inputRevision } })
  expect(calls.map(item => item.name)).toEqual(["workspace_read_file", "native_writer_start"])
  const issued = calls[1]
  if (!issued) throw new Error("Missing interpreter request")
  await evictDurableObject(stub)
  const job = await runInDurableObject(stub, async (_, { storage }) => {
    const rows = await connect(storage, fixture).host.listJobs()
    expect(rows.size).toBe(1)
    const [row] = rows.values()
    if (!row) throw new Error("Missing durable enqueue")
    expect(row.job.owner).toMatchObject(ownerID)
    expect(value).toMatchObject({ job: { requestID: row.job.requestID } })
    return row.job
  })
  const { requestID, owner } = job
  const bundle = await runInDurableObject(stub, async (_, { storage }) => {
    const { host } = connect(storage, fixture)
    const start = (await registeredTools(host.tools())).get(issued.name)
    if (!start) throw new Error("Missing native tool")
    const replay = await start.execute(issued.input, issued.context)
    expect(JSON.parse(replay.content)).toEqual({ requestID, inputRevision, status: "queued" })
    await expect(start.execute({ revisionID: crypto.randomUUID() }, issued.context)).rejects.toThrow("unavailable")
    expect([...(await host.listJobs()).values()].map(row => row.job)).toEqual([job])
    const claim = await host.claim(requestID, machine, collectorID, claimNonce)
    if (!claim.bundle || claim.replayed) throw new Error("Expected a single issued job")
    expect(await host.claim(requestID, machine, collectorID, claimNonce)).toEqual({ ...claim, replayed: true })
    return claim.bundle
  })
  await evictDurableObject(stub)
  await runInDurableObject(stub, async (_, { storage }) => {
    const ports = connect(storage, fixture)
    // Inject a successor in the same session before delivering the original collector callback.
    const before = await replaceTurn(ports.store)
    await ports.host.submitProof(requestID, claimNonce, receipt(bundle))
    await expect(nativeResult(ports.host, requestID)).rejects.toThrow("another operation")
    expect(await ports.store.get()).toEqual(before)
    expect(await ports.usage.get(owner.turnID)).toEqual(measured)
    expect(await ports.usage.get(before.turnID)).toBeUndefined()
  })
  expect(fixture.operations).toEqual(["workspace-try-native-writer"])
  expect(await readWorkspaceHead(fixture.api)).toEqual({ revisionID: inputRevision })
})

async function replaceTurn(store: ConversationStore) {
  const prior = await store.get()
  const next = newTurn({ state: "accepted", delivery: "queue", digest: "b".repeat(64) })
  const reservationID = crypto.randomUUID()
  await store.patch({ turnID: next.id, turns: [...(prior.turns ?? []), { ...next, state: "dispatched", sessionID: call.sessionID, reservationID }],
    budgetReservation: { reservationID, dispatched: true } })
  const current = await store.get()
  if (current.turnID !== next.id || current.sessionID !== call.sessionID) throw new Error("Missing successor")
  return { ...current, turnID: next.id }
}

function checkHost(instance: Conversation, storage: DurableObjectStorage, fixture: Workspace) {
  const checks: ConversationWorkspaceChecks = Reflect.get(instance, "workspaceChecks")
  const dispatcher: ConversationWorkspaceCheckDispatcher = Reflect.get(instance, "checkDispatcher")
  const { store, grants, usage } = connect(storage, fixture)
  Reflect.set(instance, "nativeUsage", usage)
  const config = () => ({ collectorID: fixture.collectorID, imageID: checkerImage || machine.imageID, timeoutMs: timeoutCheck ? 15000 : 30000, platform: "linux/amd64" })
  Reflect.get(checks, "options").embeddedSource = fixture.source
  Object.assign(Reflect.get(dispatcher, "options"), {
    config, usage, turnCommand: grants.command.bind(grants), register: async () => {},
  })
  const port = new TurnNativeChecks({
    store, grants, checks, dispatcher, config, admission: task => task(),
    host: { source: fixture.source, connect() {}, async publish() { throw new Error("No successor publication") } },
  })
  const collector = async (path: string, body: unknown) => {
    const response = await dispatcher.fetch(new Request(`https://fixture/workspace/check-collector/${path}`, {
      ...(path === "pending" || body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    }))
    if (!response.ok) throw new Error(await response.text())
    return response.json<Record<string, unknown>>()
  }
  return { store, dispatcher, port, collector, grants, usage }
}

async function checkProgram(fault: "lost acknowledgement" | "revoke") {
  const fixture = await workspace(checkerFiles)
  const stub = env.CONVERSATION.getByName(fixture.conversationID)
  const { turnID } = await runInDurableObject(stub, (_, { storage }) => activate(fixture, connect(storage, fixture)))
  const tools = await registeredTools(nativeCheckTools(() => ({
    async start(revision, identity, signal) {
      const queued = await runInDurableObject(stub, (instance, { storage }) =>
        checkHost(instance, storage, fixture).port.start(revision, identity, signal))
      if (fault === "lost acknowledgement") throw new Error("Lost check acknowledgement")
      return queued
    },
    wait: (id, session, identity, signal) => runInDurableObject(stub, (instance, { storage }) => {
      if (fault !== "revoke") throw new Error("No automatic retry")
      const { port, dispatcher, grants } = checkHost(instance, storage, fixture)
      const wait = dispatcher.waitForCompletion.bind(dispatcher)
      dispatcher.waitForCompletion = async (request, active) => {
        const pending = wait(request, active)
        await grants.revoke(turnID)
        return pending
      }
      return port.wait(id, session, identity, signal)
    }),
  })))
  return { tools, stub, fixture, turnID }
}

it.each(checkerImage ? [collectorLoss] : [false, true])("Code Mode check reuses one attempt after eviction and protects its successor (lost collector: %s)", async lost => {
  const { tools, stub, fixture, turnID } = await checkProgram("lost acknowledgement")
  const { inputRevision, collectorID } = fixture
  const code = `try { return await tools.native_check_start({revisionID:"${inputRevision}"}) } catch { return "no receipt" }`
  const { calls, value } = await scopedProgram(code, tools, call)
  expect(value).toBe("no receipt")
  const [issued] = calls
  if (!issued) throw new Error("Missing check")
  // Regression: the completed export's 90s timer used to keep the object
  // alive past the eviction deadline. A recreated tool alone cannot prove this.
  await expect(evictDurableObject(stub)).resolves.toBeUndefined()
  const claimRequest = { collectorID, imageID: checkerImage || machine.imageID, claimRequestID: crypto.randomUUID() }
  const queuedID = await runInDurableObject(stub, async (instance, { storage }) => {
    const { port, collector } = checkHost(instance, storage, fixture)
    const queued = (await collector("pending", {})).pending
    expect(queued).toHaveLength(1)
    const start = (await registeredTools(nativeCheckTools(() => port))).get(issued.name)
    if (!start) throw new Error("Missing check tool")
    const replay = JSON.parse((await start.execute(issued.input, issued.context)).content)
    await expect(start.execute({ revisionID: crypto.randomUUID() }, issued.context)).rejects.toThrow("unavailable")
    expect(queued).toMatchObject([{ requestID: replay.requestID, status: "queued" }])
    expect(replay).toEqual({ requestID: expect.any(String), inputRevision, status: "queued" })
    return replay.requestID
  })
  const post = workCollector(fixture.conversationID, claimRequest)
  const claimed = parseWorkspaceCheckCollectorClaim((await post("claim", claimRequest)).claim)
  const { requestID } = claimed.workspaceCheck
  expect(requestID).toBe(queuedID)
  const source = await runInDurableObject(stub, async (instance, { storage }) => {
    const { collector } = checkHost(instance, storage, fixture)
    const route = `attempts/${claimed.attemptID}`
    expect(await collector(route + "/freshness", undefined)).toMatchObject({ status: "current" })
    return collector(route + "/source", undefined)
  })
  // Evict with the durable claim outstanding, before a long external check
  // can let workerd retire the idle actor on its own.
  await evictDurableObject(stub)
  const complete = await checkCompletion(claimed, source, lost)
  const next = await runInDurableObject(stub, async (instance, { storage }) => {
    const { store, collector, dispatcher } = checkHost(instance, storage, fixture)
    expect((await collector("claim", claimRequest)).claim).toEqual(claimed)
    const before = await replaceTurn(store)
    expect(await dispatcher.observation(claimed.workspaceCheck.requestID)).toBeUndefined()
    return before
  })
  const deliver = () => post(`attempts/${claimed.attemptID}/complete`, complete)
  const accepted = complete ? (await deliver()).execution : await runInDurableObject(stub, (instance, { storage }) =>
    checkHost(instance, storage, fixture).dispatcher.get(requestID))
  if (complete) expect((await deliver()).execution).toEqual(accepted)
  else expect(accepted).toMatchObject({ status: "claimed", receipt: null, cleanupReconciledAt: null })
  const verifyOwner = (held: boolean) => runInDurableObject(stub, async (instance, { storage }) => {
    const { port, store, dispatcher, collector, usage } = checkHost(instance, storage, fixture)
    expect(await dispatcher.get(requestID)).toMatchObject({ status: lost ? "claimed" : "completed", attempt: { attemptID: claimed.attemptID } })
    await expect(port.wait(requestID, call.sessionID)).rejects.toThrow("WORKSPACE_CHECK_TURN_AUTHORITY_CONFLICT")
    expect(await store.get()).toEqual(next)
    expect((await collector("pending", {})).pending).toEqual(held ? [expect.objectContaining({ requestID, attemptID: claimed.attemptID })] : [])
    expect(await usage.get(next.turnID)).toBeUndefined()
    expect(await usage.charge(turnID)).toEqual({ turnID, charge: { kind: "unknown", reason: "machine_pending" } })
    return usage.get(turnID)
  })
  const before = await verifyOwner(ambiguousStopCheck || lost)
  if (ambiguousStopCheck || lost) {
    const proof = await verifyWorkFence(claimed, complete, accepted, post)
    expect(await verifyOwner(false)).toEqual(before)
    if (proof) console.log("Linux Work fence", JSON.stringify({ ...proof, original: turnID, successor: next.turnID,
      busyBeforeCleanup: true, releasedAfterCleanup: true, oldCompletionReplayPreservedSuccessor: lost ? null : true,
      oldReconcileReplayPreservedSuccessor: true, usage: "pending", charge: "unknown", exitCode: null }))
  }
  await evictDurableObject(stub)
  await runInDurableObject(stub, (instance, { storage }) => { checkHost(instance, storage, fixture) })
  await verifyWorkReceipt(stub, { original: turnID, successor: next.turnID }, claimed, complete)
}, 120000)

it("denies escalation and interrupts a registered native result wait on operator revocation", async () => {
  const { tools, fixture } = await checkProgram("revoke")
  const denied = JSON.stringify({ revisionID: fixture.inputRevision, argv: ["sh"], secrets: ["token"] })
  await expect(scopedProgram(`return await tools.native_check_start(${denied})`, tools, call)).rejects.toThrow()
  const code = `const job=JSON.parse(await tools.native_check_start({revisionID:"${fixture.inputRevision}"}));
    return await tools.native_check_result({requestID:job.requestID})`
  await expect(scopedProgram(code, tools, call)).rejects.toThrow(/grant unavailable/)
})
