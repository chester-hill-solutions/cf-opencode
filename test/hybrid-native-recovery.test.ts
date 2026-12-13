import { env, evictDurableObject, runInDurableObject } from "cloudflare:test"
import { expect, it } from "vitest"
import { workspacePhase } from "../bench/hybrid/storage/workspace-api.mjs"
import { applyWorkspaceEdits, createWorkspace, readWorkspaceHead, readWorkspaceRevision, type WorkspaceObjectAPI } from "../runtime/stow/workspace.mjs"
import { OperatorNativeCheckGrants } from "../src/conversation/native-check-grants"
import { NativeExecutionUsage } from "../src/conversation/native-execution-usage"
import { NATIVE_CHECK_WRITE_SCOPE } from "../src/conversation/requests"
import { StowNativeWriterHost } from "../src/conversation/stow-native-writer"
import { TurnNativeWriter } from "../src/conversation/turn-native-writer"
import { matchesWorkspaceCheckTurnOwner } from "../src/conversation/workspace-checks"
import { ConversationStore } from "../src/state"
import { StowWorkspaceCheckSource } from "../src/stow-workspace-check-source"
import { newTurn, turnDigest } from "../src/turns"
import { verifyWorkspaceCheckSnapshot } from "../src/workspace-check-snapshot"
import { parseWorkspaceRepositoryReceipt } from "../src/workspace-repository"
import { buildWorkspaceRevisionSnapshot } from "../src/workspace-revision-snapshot"

const call = { sessionID: "ses_hybrid", messageID: "msg_1", callID: "call1" }
const claimNonce = "abcdefghijklmnopqrstuvwx12345678"
const machine = { schemaVersion: 1, profile: "offline-qemu-arm64-v1", accelerator: "hvf",
  imageID: "sha256:" + "2".repeat(64), identityHash: "2".repeat(64) }
const measured = { state: "measured", starts: 1, activeMs: 1000, costUSD: null }

function objects(prefix: string): WorkspaceObjectAPI {
  return {
    async get(key) {
      const object = await env.CHECKPOINTS.get(prefix + key)
      if (!object) throw Object.assign(new Error("Missing workspace object"), { status: 404 })
      return { data: new Uint8Array(await object.arrayBuffer()), etag: object.etag }
    },
    async put(key, value, { ifNoneMatch, ifMatch }) {
      if (!ifNoneMatch && !ifMatch) throw new Error("Unconditional workspace write")
      const onlyIf = ifNoneMatch ? { etagDoesNotMatch: ifNoneMatch } : { etagMatches: ifMatch }
      const saved = await env.CHECKPOINTS.put(prefix + key, new Uint8Array(value), { onlyIf })
      if (!saved) throw Object.assign(new Error("Workspace precondition failed"), { status: 412 })
    },
  }
}

async function workspace() {
  const conversationID = crypto.randomUUID()
  const api = objects(`hybrid-test/${conversationID}/`)
  const revisionID = crypto.randomUUID(), inputRevision = crypto.randomUUID()
  const imported = parseWorkspaceRepositoryReceipt({ schemaVersion: 1, repository: "https://github.com/example/hybrid",
    baseBranch: "main", workingBranch: "work/hybrid", bindingID: crypto.randomUUID(), status: "bound", baseCommit: "a".repeat(40) })
  const path = "input.txt", data = new TextEncoder().encode("imported")
  const root = await buildWorkspaceRevisionSnapshot(imported, imported.baseCommit, revisionID, [{ path, data, mode: 0o644 }])
  const binding = { ...imported, baseCommit: root.commit }
  const snapshot = { ...root, workspaceRepository: binding }
  expect(await createWorkspace(api, [{ path, data }], revisionID)).toMatchObject({ status: "committed" })
  expect(await applyWorkspaceEdits(api, revisionID, [{ path, data: "edited" }], inputRevision)).toMatchObject({ status: "committed" })
  const source = new StowWorkspaceCheckSource({
    base: async () => ({ revisionID, snapshot }),
    head: async () => (await readWorkspaceHead(api)).revisionID,
    read: async id => {
      const revision = await readWorkspaceRevision(api, id)
      return { ...revision, files: revision.files.map(({ path, mode, data }) => ({ path, mode, data })) }
    },
  })
  return { conversationID, api, source, binding, inputRevision, collectorID: crypto.randomUUID(), operations: new Array<string>() }
}

type Workspace = Awaited<ReturnType<typeof workspace>>

function connect(storage: DurableObjectStorage, fixture: Workspace, losePublicationReply = false) {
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

async function admit(fixture: Workspace, { store, grants, writer }: ReturnType<typeof connect>) {
  const grant = { scope: NATIVE_CHECK_WRITE_SCOPE, paths: ["result.bin"] }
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
  const queued = await writer.start(fixture.inputRevision, call)
  expect(queued).toMatchObject({ status: "queued", inputRevision: fixture.inputRevision })
  return { requestID: queued.requestID, turnID, operationID: reservationID }
}

type Bundle = NonNullable<Awaited<ReturnType<StowNativeWriterHost["claim"]>>["bundle"]>

// Only the private collector is simulated. No native VM, interpreter or provider is started.
function receipt({ job, reservation, owner }: Bundle) {
  const { jobID, expectedRevision, candidateRevisionID, fence } = owner
  const verifiedStopEvidence = { jobID, expectedRevision, candidateRevisionID, fence, verified: true, vmStarted: true,
    qemuStopped: true, cleanupConfirmed: true, identitySHA256: "4".repeat(64) }
  const facts = { identity: machine, inputTree: job.treeOID, snapshotSHA256: job.snapshotSHA256,
    startedAt: "2026-12-02T12:00:00.000Z", stoppedAt: "2026-12-02T12:00:01.000Z" }
  const edits = [{ path: "result.bin", data: [0, 255], executable: false }]
  return { status: "publish", facts, publication: { ...reservation, fence, verifiedStopEvidence, edits } }
}

async function claim(fixture: Workspace, ports: ReturnType<typeof connect>) {
  const { requestID, turnID, operationID } = await admit(fixture, ports)
  const { collectorID, binding, inputRevision, source } = fixture
  const { host, usage } = ports
  const { bundle, replayed } = await host.claim(requestID, machine, collectorID, claimNonce)
  if (!bundle || replayed) throw new Error("Expected initial handoff")
  const expected = await verifyWorkspaceCheckSnapshot(await source.snapshot(inputRevision, binding))
  expect(bundle.job).toMatchObject({ requestID, inputRevision, binding, paths: ["result.bin"],
    request: { argv: ["bun", "test"], commitOID: expected.commit }, treeOID: expected.tree, snapshotSHA256: expected.snapshotSHA256,
    owner: { turnID, operationID, sessionID: call.sessionID, revisionID: inputRevision } })
  expect(await usage.get(turnID)).toMatchObject({ state: "pending" })
  return bundle
}

it("recovers a committed native publication after eviction without moving the newer head or double-counting execution", async () => {
  const fixture = await workspace()
  const { conversationID, api, collectorID, operations, inputRevision } = fixture
  const stub = env.CONVERSATION.getByName(conversationID)
  const bundle = await runInDurableObject(stub, async (_, runtime) => claim(fixture, connect(runtime.storage, fixture)))
  const { job: { requestID, owner, candidateRevision } } = bundle
  await evictDurableObject(stub)
  await runInDurableObject(stub, async (_, runtime) => {
    const { host, writer, usage } = connect(runtime.storage, fixture, true)
    expect(await host.claim(requestID, machine, collectorID, claimNonce)).toEqual({ claimed: true, replayed: true, bundle })
    await host.submitProof(requestID, claimNonce, receipt(bundle))
    expect(await usage.get(owner.turnID)).toEqual(measured)
    expect(await writer.observe(requestID, call.sessionID)).toMatchObject({ status: "unknown" })
    expect(await writer.hasUnresolvedJob(requestID, owner)).toBe(true)
  })
  expect(await readWorkspaceHead(api)).toMatchObject({ revisionID: candidateRevision })
  const later = crypto.randomUUID()
  expect(await applyWorkspaceEdits(api, candidateRevision, [{ path: "input.txt", data: "later" }], later)).toMatchObject({ status: "committed" })
  await evictDurableObject(stub)
  await runInDurableObject(stub, async (_, runtime) => {
    const { host, writer, usage } = connect(runtime.storage, fixture)
    const recovered = await writer.reconcile(requestID)
    expect(recovered).toMatchObject({ status: "published", inputRevision, requestID, publishedRevision: candidateRevision })
    expect(await writer.start(inputRevision, call)).toEqual(recovered)
    expect(await host.claim(requestID, machine, collectorID, claimNonce)).toEqual({ claimed: false })
    expect(await writer.hasUnresolvedJob(requestID, owner)).toBe(false)
    expect(await usage.get(owner.turnID)).toEqual(measured)
  })
  expect(operations).toEqual(["workspace-try-native-writer", "workspace-publish-native-edits", "workspace-inspect-native-writer"])
  expect(await readWorkspaceHead(api)).toMatchObject({ revisionID: later })
  const result = { path: "result.bin", data: Uint8Array.of(0, 255), executable: false }
  const input = (value: string) => ({ path: "input.txt", data: new TextEncoder().encode(value) })
  expect((await readWorkspaceRevision(api, inputRevision)).files).toMatchObject([input("edited")])
  expect(await readWorkspaceRevision(api, candidateRevision)).toMatchObject({ parentRevision: inputRevision, files: [input("edited"), result] })
  expect(await readWorkspaceRevision(api, later)).toMatchObject({ parentRevision: candidateRevision, files: [input("later"), result] })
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
    expect(await ports.host.claim(requestID, machine, collectorID, claimNonce)).toEqual({ claimed: false })
    expect(await ports.writer.reconcile(requestID)).toMatchObject({ status: "finished", nativeOutcome: "stale" })
    expect(await ports.usage.get(turnID)).toEqual({ state: "not_started", starts: 0, activeMs: 0, costUSD: 0 })
  })
  expect(operations).toEqual(["workspace-try-native-writer"])
  expect(await readWorkspaceHead(api)).toMatchObject({ revisionID: later })
})

it("rejects mismatched proof and discards verified output after revocation while retaining measured usage", async () => {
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
    await host.submitProof(requestID, claimNonce, receipt(bundle))
    expect(await grants.revoke(owner.turnID)).toBe(true)
  })
  await evictDurableObject(stub)
  await runInDurableObject(stub, async (_, runtime) => {
    const { writer, usage } = connect(runtime.storage, fixture)
    expect(await writer.reconcile(requestID)).toMatchObject({ status: "finished", nativeOutcome: "revoked" })
    expect(await usage.get(owner.turnID)).toEqual(measured)
  })
  expect(operations).toEqual(["workspace-try-native-writer", "workspace-abort-native-writer"])
  expect(await readWorkspaceHead(api)).toMatchObject({ revisionID: inputRevision })
  const next = await applyWorkspaceEdits(api, inputRevision, [{ path: "other.txt", data: "released" }], crypto.randomUUID())
  expect(next).toMatchObject({ status: "committed" })
})
