import { env, runInDurableObject } from "cloudflare:test"
import { expect, it } from "vitest"
import { TurnNativeWriter, type EmbeddedNativeWriter, type NativeWriterJob, type NativeWriterObservation } from "../src/conversation/turn-native-writer"
import { OperatorNativeCheckGrantDenied } from "../src/conversation/native-check-grants"
import { ConversationStore } from "../src/state"
import { buildWorkspaceRevisionSnapshot } from "../src/workspace-revision-snapshot"
import { nativeWriterEditsSHA256 } from "../src/native-writer-edits"
import type { WorkspaceRepositoryReceipt } from "../src/workspace-repository"
import { StowNativeWriterHost } from "../src/conversation/stow-native-writer"
import { NativeExecutionUsage } from "../src/conversation/native-execution-usage"

async function fixture(storage: DurableObjectStorage, hostOverride?: EmbeddedNativeWriter,
  usageOverride?: Pick<NativeExecutionUsage, "record">) {
  const binding: WorkspaceRepositoryReceipt = { schemaVersion: 1, repository: "https://github.com/test/writer", baseBranch: "main",
    workingBranch: "work/writer", bindingID: crypto.randomUUID(), status: "bound", baseCommit: "a".repeat(40) }
  const revision = crypto.randomUUID(), sessionID = "ses_native_writer"
  const call = { sessionID, messageID: "msg_a", callID: "call1" }
  const state = { ...await new ConversationStore(storage).get(), workspaceRepository: binding, sessionID,
    turnID: "turn_" + crypto.randomUUID(), budgetReservation: { reservationID: crypto.randomUUID(), dispatched: true } }
  const machine = { authorized: true, attempts: 0, cancellations: 0, loseEnqueue: false, loseSettlement: false, publish: 0, discard: 0 }
  const usageRecords: Array<{ requestID: string; sample: { state: string } }> = []
  let seen: NativeWriterObservation = { status: "queued" }
  const host: EmbeddedNativeWriter = { connect() {},
    async start() { machine.attempts++; if (machine.loseEnqueue) throw new Error("lost enqueue reply") },
    async cancelUnissued() { machine.cancellations++; return false },
    async observe() { return seen },
    async inspect() { throw new Error("No staged candidate") },
    async settle(job, decision) {
      if (decision === "publish") { machine.publish++; seen = { status: "published", revisionID: job.candidateRevision } }
      else { machine.discard++; seen = { status: "discarded" } }
      if (machine.loseSettlement) throw new Error("lost Stow reply")
      return seen
    },
  }
  const activeHost = hostOverride ?? host
  const connect = () => {
    const coordinator = new TurnNativeWriter({ storage, store: { get: async () => state }, host: activeHost, source: {
      head: async () => { throw new Error("grant pins the head") },
      snapshot: async id => buildWorkspaceRevisionSnapshot(binding, binding.baseCommit, id, []),
    }, config: () => ({ imageID: "sha256:" + "2".repeat(64), timeoutMs: 60000 }),
    grants: { async writeGrant() { return ["result.bin"] }, async assertWritePublication() {
      if (!machine.authorized) throw new OperatorNativeCheckGrantDenied()
    } }, usage: usageOverride ?? { async record(_owner, requestID, sample) { usageRecords.push({ requestID, sample }) } },
    admission: task => task() })
    activeHost.connect(coordinator)
    return coordinator
  }
  return { connect, host: activeHost, machine, call, revision, state, usageRecords,
    observe: (value: NativeWriterObservation) => { seen = value } }
}

it("recovers a lost native enqueue and publication acknowledgement across coordinator recreation", async () => {
  await runInDurableObject(env.CONVERSATION.getByName("native-writer-replay"), async (_, runtime) => {
    const f = await fixture(runtime.storage)
    f.machine.loseEnqueue = true
    const first = await f.connect().start(f.revision, f.call)
    expect(first.status).toBe("unknown")
    const launched: NativeWriterJob[] = []
    expect(await f.connect().claim(first.requestID, async job => { launched.push(job) })).toBe(true)
    expect(await f.connect().claim(first.requestID, async job => { launched.push(job) })).toBe(false)
    expect(await f.connect().start(f.revision, f.call)).toMatchObject({ status: "running", requestID: first.requestID })
    expect(f.machine.attempts).toBe(1)
    expect(launched).toHaveLength(1)
    f.observe({ status: "stopped", outcome: "passed" })
    f.machine.loseSettlement = true
    expect(await f.connect().observe(first.requestID, f.call.sessionID)).toMatchObject({ status: "unknown" })
    f.machine.authorized = false
    expect(await f.connect().reconcile(first.requestID)).toMatchObject({ status: "published", publishedRevision: launched[0]?.candidateRevision })
    expect(f.machine.publish).toBe(1)
    expect(f.machine.discard).toBe(0)
  })
})

it("keeps the exact pinned native job fail closed when its durable row is malformed or mismatched", async () => {
  await runInDurableObject(env.CONVERSATION.getByName("native-writer-pin-integrity"), async (_, runtime) => {
    const f = await fixture(runtime.storage)
    const writer = f.connect()
    const started = await writer.start(f.revision, f.call)
    const owner = { turnID: f.state.turnID, sessionID: f.call.sessionID,
      operationID: f.state.budgetReservation.reservationID }
    expect(await writer.hasUnresolvedJob(started.requestID, owner)).toBe(true)
    expect(await writer.hasUnresolvedJob(crypto.randomUUID(), owner)).toBe(false)

    const key = `nativeWriterJob:v1:${started.requestID}`
    const stored = await runtime.storage.get<Record<string, unknown>>(key)
    expect(stored).toBeDefined()
    await runtime.storage.put(key, { ...stored, job: { ...(stored?.job as object), requestID: crypto.randomUUID() } })
    await expect(writer.hasUnresolvedJob(started.requestID, owner)).rejects.toThrow("malformed")
  })
})

it("keeps a busy writer queued, finishes stale inputs without launching, and refuses a revoked claim", async () => {
  await runInDurableObject(env.CONVERSATION.getByName("native-writer-queue"), async (_, runtime) => {
    const f = await fixture(runtime.storage)
    const job = await f.connect().start(f.revision, f.call)
    expect(await f.connect().claim(job.requestID, async () => "queued")).toBe(false)
    expect(await f.connect().observe(job.requestID, f.call.sessionID)).toMatchObject({ status: "queued" })
    expect(await f.connect().claim(job.requestID, async () => "stale")).toBe(false)
    expect(await f.connect().reconcile(job.requestID)).toMatchObject({ status: "finished", nativeOutcome: "stale" })
    const revoked = await f.connect().start(f.revision, { ...f.call, callID: "call2" })
    f.machine.authorized = false
    expect(await f.connect().claim(revoked.requestID, async () => { throw new Error("invalid launch") })).toBe(false)
    expect(await f.connect().reconcile(revoked.requestID)).toMatchObject({ nativeOutcome: "revoked" })
    expect(f.usageRecords.filter(item => item.requestID === job.requestID).map(item => item.sample.state)).toEqual(["pending", "not_started"])
    expect(f.usageRecords.filter(item => item.requestID === revoked.requestID).map(item => item.sample.state)).toEqual(["pending", "not_started"])
    expect(f.machine.publish + f.machine.discard).toBe(0)
  })
})

it("recovers a lost not-started usage acknowledgement only for a proven stale reservation", async () => {
  await runInDurableObject(env.CONVERSATION.getByName("native-writer-meter-not-started"), async (_, runtime) => {
    const calls: string[] = []
    let loseAck = true
    const usage = { async record(_owner: Parameters<NativeExecutionUsage["record"]>[0], _requestID: string,
      sample: Parameters<NativeExecutionUsage["record"]>[2]) {
      calls.push(sample.state)
      if (sample.state === "not_started" && loseAck) { loseAck = false; throw new Error("lost zero usage acknowledgement") }
    } }
    const f = await fixture(runtime.storage, undefined, usage)
    const job = await f.connect().start(f.revision, f.call)
    await expect(f.connect().claim(job.requestID, async () => "stale")).rejects.toThrow("lost zero usage acknowledgement")
    expect(await f.connect().reconcile(job.requestID)).toMatchObject({ status: "finished", nativeOutcome: "stale" })
    expect(calls).toEqual(["pending", "not_started", "not_started"])
    expect(f.machine.attempts).toBe(1)
  })
})

it("retains an uncertain claim, isolates the result and discards stopped output after revocation", async () => {
  await runInDurableObject(env.CONVERSATION.getByName("native-writer-unknown"), async (_, runtime) => {
    const f = await fixture(runtime.storage)
    const job = await f.connect().start(f.revision, f.call)
    await expect(f.connect().claim(job.requestID, async () => { throw new Error("lost claim") })).rejects.toThrow("lost claim")
    await expect(f.connect().observe(job.requestID, "another_session")).rejects.toThrow("another operation")
    expect(await f.connect().claim(job.requestID, async () => { throw new Error("duplicate launch") })).toBe(false)
    f.machine.authorized = false
    f.observe({ status: "queued" })
    expect(await f.connect().observe(job.requestID, f.call.sessionID)).toMatchObject({ status: "unknown" })
    expect(f.usageRecords.map(item => item.sample.state)).toEqual(["pending"])
    expect(f.machine.cancellations).toBe(0)
    expect(f.machine.discard).toBe(0)
    f.observe({ status: "stopped", outcome: "passed" })
    expect(await f.connect().reconcile(job.requestID)).toMatchObject({ status: "finished", nativeOutcome: "revoked" })
    expect(f.machine.publish).toBe(0)
    expect(f.machine.discard).toBe(1)
  })
})

it("meters a verified collector proof before settlement and recovers a lost meter acknowledgement", async () => {
  await runInDurableObject(env.CONVERSATION.getByName("native-writer-meter-proof"), async (_, runtime) => {
    const collectorID = crypto.randomUUID(), machineIdentitySHA256 = "2".repeat(64)
    const claimNonce = "abcdefghijklmnopqrstuvwx12345678"
    const identity = { schemaVersion: 1, profile: "offline-qemu-arm64-v1", accelerator: "hvf",
      imageID: "sha256:" + "2".repeat(64), identityHash: machineIdentitySHA256 }
    let reservation: Record<string, unknown> | undefined
    let loseMeasuredAck = true
    const events: string[] = []
    const post = async (operation: string, payload: Record<string, unknown>) => {
      events.push(operation)
      if (operation === "workspace-try-native-writer") {
        reservation = payload
        return { status: "owner", owner: { ...payload, kind: "native", fence: 1 } }
      }
      if (operation === "workspace-publish-native-edits") {
        return { status: "committed", revisionID: payload.candidateRevisionID, parentRevision: payload.expectedRevision }
      }
      throw new Error("unexpected writer settlement operation")
    }
    const usageStore = new NativeExecutionUsage(runtime.storage)
    const usage = { async record(owner: Parameters<NativeExecutionUsage["record"]>[0], requestID: string,
      sample: Parameters<NativeExecutionUsage["record"]>[2]) {
      events.push("meter:" + sample.state)
      await usageStore.record(owner, requestID, sample)
      if (sample.state === "measured" && loseMeasuredAck) {
        loseMeasuredAck = false
        throw new Error("lost usage acknowledgement")
      }
    } }
    const host = new StowNativeWriterHost({ storage: runtime.storage, collectorID, machineIdentityHash: machineIdentitySHA256,
      snapshot: async (revision, binding) => buildWorkspaceRevisionSnapshot(binding, binding.baseCommit, revision, []), post })
    const f = await fixture(runtime.storage, host, usage)
    const started = await f.connect().start(f.revision, f.call)
    expect(events).toEqual(["meter:pending"])
    await expect(host.claim(started.requestID, identity, collectorID, claimNonce)).resolves.toMatchObject({ claimed: true })
    const job = (await host.input(started.requestID)).job
    expect(reservation).toBeDefined()
    const now = Date.now()
    const publication = {
      ...reservation,
      fence: 1,
      edits: [{ path: "result.bin", data: [0, 255], executable: false }],
      editsSHA256: nativeWriterEditsSHA256([{ path: "result.bin", data: Uint8Array.of(0, 255), executable: false }]),
      verifiedStopEvidence: { ...reservation, fence: 1, verified: true, vmStarted: true,
        qemuStopped: true, cleanupConfirmed: true, identitySHA256: "4".repeat(64) },
    }
    const proof = { status: "publish", facts: { identity, inputTree: job.treeOID, snapshotSHA256: job.snapshotSHA256,
      startedAt: new Date(now).toISOString(), stoppedAt: new Date(now + 1000).toISOString() }, publication }
    const invalidProof = { ...proof, facts: { ...proof.facts, stoppedAt: new Date(now - 1).toISOString() } }
    await expect(host.submitProof(started.requestID, claimNonce, invalidProof)).rejects.toThrow("precedes its start")
    expect((await runtime.storage.get<Record<string, unknown>>("nativeWriterHost:v1:" + started.requestID))?.proof).toBeUndefined()
    await expect(host.submitProof(started.requestID, claimNonce, proof)).rejects.toThrow("lost usage acknowledgement")
    expect(await usageStore.get(job.owner.turnID)).toEqual({ state: "measured", starts: 1, activeMs: 1000, costUSD: null })
    expect(events).toContain("meter:measured")
    expect(events).not.toContain("workspace-publish-native-edits")
    await expect(f.connect().recordMachineUsage(started.requestID, { ...proof, facts: { ...proof.facts,
      stoppedAt: new Date(now + 2000).toISOString() } }, machineIdentitySHA256)).rejects.toThrow("terminal execution sample changed")
    expect(await f.connect().reconcile(started.requestID)).toMatchObject({ status: "published", publishedRevision: job.candidateRevision })
    expect(events.filter(event => event === "meter:measured").length).toBeGreaterThanOrEqual(3)
    expect(events.indexOf("meter:measured")).toBeLessThan(events.indexOf("workspace-publish-native-edits"))
    expect(await usageStore.get(job.owner.turnID)).toEqual({ state: "measured", starts: 1, activeMs: 1000, costUSD: null })
  })
})

it("persists an unverified collector outcome and lets only the exact later proof replace it", async () => {
  await runInDurableObject(env.CONVERSATION.getByName("native-writer-unverified-outcome"), async (_, runtime) => {
    const collectorID = crypto.randomUUID(), machineIdentityHash = "2".repeat(64)
    const claimNonce = "abcdefghijklmnopqrstuvwx12345678"
    const identity = { schemaVersion: 1, profile: "offline-qemu-arm64-v1", accelerator: "hvf" as const,
      imageID: "sha256:" + "2".repeat(64), identityHash: machineIdentityHash }
    let reservation: Record<string, unknown> | undefined
    let publications = 0
    const post = async (operation: string, payload: Record<string, unknown>) => {
      if (operation === "workspace-try-native-writer") {
        reservation = payload
        return { status: "owner", owner: { ...payload, kind: "native", fence: 3 } }
      }
      if (operation === "workspace-publish-native-edits") {
        publications++
        return { status: "committed", revisionID: payload.candidateRevisionID, parentRevision: payload.expectedRevision }
      }
      throw new Error("unexpected native writer operation")
    }
    const host = new StowNativeWriterHost({ storage: runtime.storage, collectorID, machineIdentityHash,
      snapshot: async (revision, binding) => buildWorkspaceRevisionSnapshot(binding, binding.baseCommit, revision, []), post })
    const f = await fixture(runtime.storage, host)
    const writer = f.connect()
    const started = await writer.start(f.revision, f.call)
    await expect(host.claim(started.requestID, identity, collectorID, claimNonce)).resolves.toMatchObject({ claimed: true })
    await expect(host.markUnverified(started.requestID, "wrong-claim-nonce-1234567890")).rejects.toThrow("another collector")
    await expect(host.markUnverified(started.requestID, claimNonce)).resolves.toBe(true)
    await expect(host.markUnverified(started.requestID, claimNonce)).resolves.toBe(true)
    expect(await writer.observe(started.requestID, f.call.sessionID)).toMatchObject({ status: "unknown" })
    expect((await runtime.storage.get<Record<string, unknown>>("nativeWriterHost:v1:" + started.requestID))?.outcomeUnknown).toBe(true)

    const job = (await host.input(started.requestID)).job
    const now = Date.now()
    const publication = { ...reservation, fence: 3, edits: [{ path: "result.bin", data: [0, 255], executable: false }],
      editsSHA256: nativeWriterEditsSHA256([{ path: "result.bin", data: Uint8Array.of(0, 255), executable: false }]),
      verifiedStopEvidence: { ...reservation, fence: 3, verified: true, vmStarted: true,
        qemuStopped: true, cleanupConfirmed: true, identitySHA256: machineIdentityHash } }
    const proof = { status: "publish", facts: { identity, inputTree: job.treeOID, snapshotSHA256: job.snapshotSHA256,
      startedAt: new Date(now).toISOString(), stoppedAt: new Date(now + 1000).toISOString() }, publication }
    await host.submitProof(started.requestID, claimNonce, proof)
    expect((await runtime.storage.get<Record<string, unknown>>("nativeWriterHost:v1:" + started.requestID))?.outcomeUnknown).toBeUndefined()
    expect(await host.observe(job)).toMatchObject({ status: "stopped", outcome: "passed" })
    await expect(host.markUnverified(started.requestID, claimNonce)).resolves.toBe(false)
    expect(await writer.reconcile(started.requestID)).toMatchObject({ status: "published", publishedRevision: job.candidateRevision })
    await expect(host.markUnverified(started.requestID, claimNonce)).resolves.toBe(false)
    expect(await writer.observe(started.requestID, f.call.sessionID)).toMatchObject({ status: "published" })
    expect(publications).toBe(1)
  })
})

it("fences a revoked preparing handoff before cancellation and recovers a lost cancel acknowledgement", async () => {
  await runInDurableObject(env.CONVERSATION.getByName("native-writer-handoff-cancel"), async (_, runtime) => {
    const collectorID = crypto.randomUUID(), machineIdentityHash = "2".repeat(64)
    const claimNonce = "abcdefghijklmnopqrstuvwx12345678"
    const identity = { schemaVersion: 1, profile: "offline-qemu-arm64-v1", accelerator: "hvf",
      imageID: "sha256:" + "2".repeat(64), identityHash: machineIdentityHash }
    let stowReserved = false, stowCancelled = false, loseReserve = true, loseCancel = true
    const operations: Array<{ operation: string; payload: Record<string, unknown> }> = []
    const post = async (operation: string, payload: Record<string, unknown>) => {
      operations.push({ operation, payload })
      if (operation === "workspace-try-native-writer") {
        stowReserved = true
        if (loseReserve) { loseReserve = false; throw new Error("lost Stow reserve acknowledgement") }
        return { status: "owner", owner: { ...payload, kind: "native", fence: 1 } }
      }
      if (operation === "workspace-cancel-unissued-native-writer") {
        if (!stowReserved) return { status: "unknown" }
        stowCancelled = true
        if (loseCancel) { loseCancel = false; throw new Error("lost Stow cancellation acknowledgement") }
        return { status: "cancelled" }
      }
      throw new Error("unexpected Stow operation")
    }
    const makeHost = () => new StowNativeWriterHost({ storage: runtime.storage,
      snapshot: async (revision, binding) => buildWorkspaceRevisionSnapshot(binding, binding.baseCommit, revision, []),
      post, collectorID, machineIdentityHash })
    const f = await fixture(runtime.storage, makeHost())
    const queued = await f.connect().start(f.revision, f.call)
    await expect((f.host as StowNativeWriterHost).claim(queued.requestID, identity, collectorID, claimNonce))
      .rejects.toThrow("lost Stow reserve acknowledgement")
    expect(stowReserved).toBe(true)
    const hostKey = "nativeWriterHost:v1:" + queued.requestID
    const priorHostRow = await runtime.storage.get<Record<string, unknown>>(hostKey)
    expect(priorHostRow).toBeDefined()
    if (priorHostRow) {
      delete priorHostRow.claimIdentity
      await runtime.storage.put(hostKey, priorHostRow)
    }
    f.machine.authorized = false
    expect(await f.connect().reconcile(queued.requestID)).toMatchObject({ status: "unknown" })
    expect(stowCancelled).toBe(true)
    expect(f.usageRecords.map(item => item.sample.state)).toEqual(["pending"])

    // Reconstruct both private host and coordinator over the same durable stores.
    const recovered = await fixture(runtime.storage, makeHost())
    recovered.machine.authorized = false
    expect(await recovered.connect().reconcile(queued.requestID)).toMatchObject({ status: "finished", nativeOutcome: "revoked" })
    expect(recovered.usageRecords.map(item => item.sample.state)).toEqual(["not_started"])
    expect(stowCancelled).toBe(true)
    expect(await (recovered.host as StowNativeWriterHost).claim(queued.requestID, identity, collectorID, claimNonce))
      .toMatchObject({ claimed: false })
    await expect((recovered.host as StowNativeWriterHost).submitProof(queued.requestID, claimNonce, {}))
      .rejects.toThrow("cancelled")
    const restoredJob = (await (recovered.host as StowNativeWriterHost).input(queued.requestID)).job
    await expect((recovered.host as StowNativeWriterHost).settle(restoredJob, "discard"))
      .rejects.toThrow("cancelled")

    const reserves = operations.filter(item => item.operation === "workspace-try-native-writer")
    const cancellations = operations.filter(item => item.operation === "workspace-cancel-unissued-native-writer")
    expect(reserves).toHaveLength(1)
    expect(cancellations).toHaveLength(2)
    expect(cancellations[0]?.payload).toEqual(reserves[0]?.payload)
    expect(cancellations[1]?.payload).toEqual(reserves[0]?.payload)
    expect(Object.keys(cancellations[0]?.payload ?? {}).sort()).toEqual(["candidateRevisionID", "expectedRevision", "intentSHA256", "jobID"])
    expect(await recovered.connect().handoffReady(queued.requestID, { collectorID, claimNonce })).toBe(false)
  })
})

it("does not cancel a delivered handoff; revoked issued work still needs a verified stop", async () => {
  await runInDurableObject(env.CONVERSATION.getByName("native-writer-handoff-issued"), async (_, runtime) => {
    const f = await fixture(runtime.storage)
    const job = await f.connect().start(f.revision, f.call)
    const handoff = { collectorID: crypto.randomUUID(), claimNonce: "abcdefghijklmnopqrstuvwx12345678" }
    expect(await f.connect().claim(job.requestID, async () => undefined, handoff)).toBe(true)
    f.machine.authorized = false
    expect(await f.connect().reconcile(job.requestID)).toMatchObject({ status: "queued" })
    expect(f.machine.cancellations).toBe(0)
    expect(f.usageRecords.map(item => item.sample.state)).toEqual(["pending"])
    f.observe({ status: "stopped", outcome: "passed" })
    expect(await f.connect().reconcile(job.requestID)).toMatchObject({ status: "finished", nativeOutcome: "revoked" })
    expect(f.machine.publish).toBe(0)
    expect(f.machine.discard).toBe(1)
    expect(f.machine.cancellations).toBe(0)
  })
})

it("reconstructs the same prepare handoff after a lost Stow reply without issuing a second claim", async () => {
  await runInDurableObject(env.CONVERSATION.getByName("native-writer-handoff-replay"), async (_, runtime) => {
    const f = await fixture(runtime.storage)
    const job = await f.connect().start(f.revision, f.call)
    const handoff = { collectorID: crypto.randomUUID(), claimNonce: "abcdefghijklmnopqrstuvwx12345678" }
    const reservations: string[] = []
    const prepare = async (value: NativeWriterJob) => {
      expect(value.requestID).toBe(job.requestID)
      reservations.push(handoff.collectorID + ":" + handoff.claimNonce)
      if (reservations.length === 1) throw new Error("Stow accepted reservation but reply was lost")
    }

    await expect(f.connect().claim(job.requestID, prepare, handoff)).rejects.toThrow("reply was lost")
    expect(await f.connect().claim(job.requestID, async () => { throw new Error("competing claim ran") },
      { collectorID: crypto.randomUUID(), claimNonce: "abcdefghijklmnopqrstuvwx87654321" })).toBe(false)
    expect(await f.connect().claim(job.requestID, prepare, handoff)).toBe(true)
    expect(await f.connect().claim(job.requestID, async () => { throw new Error("ready handoff replayed") }, handoff)).toBe(false)
    expect(reservations).toEqual([handoff.collectorID + ":" + handoff.claimNonce, handoff.collectorID + ":" + handoff.claimNonce])

    // The collector's durable launch ledger supplies the external execution receipt;
    // a DO replay can observe and settle it without preparing or launching again.
    f.observe({ status: "stopped", outcome: "passed" })
    expect(await f.connect().observe(job.requestID, f.call.sessionID)).toMatchObject({ status: "published" })
    expect(f.machine.publish).toBe(1)
  })
})

it("keeps an uncertain prepare unknown after revocation and never retries it", async () => {
  await runInDurableObject(env.CONVERSATION.getByName("native-writer-handoff-revoked"), async (_, runtime) => {
    const f = await fixture(runtime.storage)
    const job = await f.connect().start(f.revision, f.call)
    const handoff = { collectorID: crypto.randomUUID(), claimNonce: "abcdefghijklmnopqrstuvwx12345678" }
    let attempts = 0
    await expect(f.connect().claim(job.requestID, async () => {
      attempts++
      throw new Error("lost Stow acknowledgement")
    }, handoff)).rejects.toThrow("acknowledgement")
    f.machine.authorized = false
    expect(await f.connect().claim(job.requestID, async () => {
      attempts++
    }, handoff)).toBe(false)
    expect(await f.connect().reconcile(job.requestID)).toMatchObject({ status: "unknown" })
    expect(attempts).toBe(1)
    expect(f.machine.publish + f.machine.discard).toBe(0)
  })
})

it("cancels a privately prepared bundle only when the coordinator never issued it", async () => {
  await runInDurableObject(env.CONVERSATION.getByName("native-writer-bundle-before-ready"), async (_, runtime) => {
    const collectorID = crypto.randomUUID(), machineIdentityHash = "2".repeat(64), claimNonce = "abcdefghijklmnopqrstuvwx12345678"
    const identity = { schemaVersion: 1, profile: "offline-qemu-arm64-v1", accelerator: "hvf",
      imageID: "sha256:" + "2".repeat(64), identityHash: machineIdentityHash }
    const operations: string[] = []
    const host = new StowNativeWriterHost({ storage: runtime.storage, collectorID, machineIdentityHash,
      snapshot: async (revision, binding) => buildWorkspaceRevisionSnapshot(binding, binding.baseCommit, revision, []),
      post: async (operation, payload) => {
        operations.push(operation)
        if (operation === "workspace-try-native-writer") return { status: "owner", owner: { ...payload, kind: "native", fence: 1 } }
        if (operation === "workspace-cancel-unissued-native-writer") return { status: "cancelled" }
        throw new Error("unexpected operation")
      },
    })
    // Interrupt exactly after the host saves the bundle but before the coordinator saves 'ready'.
    const storage = new Proxy(runtime.storage, { get(target, key) {
      if (key === "put") return async (name: string, row: { handoff?: { phase: string } }) => {
        if (row.handoff?.phase === "ready") throw new Error("lost coordinator before issuance")
        await target.put(name, row)
      }
      const value = Reflect.get(target, key)
      return typeof value === "function" ? value.bind(target) : value
    } })
    const f = await fixture(storage, host)
    const job = await f.connect().start(f.revision, f.call)
    await expect(host.claim(job.requestID, identity, collectorID, claimNonce)).rejects.toThrow("before issuance")
    const saved = await runtime.storage.get<{ bundle: unknown }>("nativeWriterHost:v1:" + job.requestID)
    expect(saved?.bundle).toBeDefined()
    const details = (await host.input(job.requestID)).job
    expect(await host.cancelUnissued(details, { collectorID, claimNonce })).toBe(false)
    f.machine.authorized = false
    expect(await f.connect().reconcile(job.requestID)).toMatchObject({ nativeOutcome: "revoked" })
    expect(await host.claim(job.requestID, identity, collectorID, claimNonce)).toEqual({ claimed: false })
    expect(operations).toEqual(["workspace-try-native-writer", "workspace-cancel-unissued-native-writer"])
  })
})

it("does not enqueue a writer cancelled during preparation", async () => {
  await runInDurableObject(env.CONVERSATION.getByName("writer-deadline"), async (_, runtime) => {
    const deadline = new AbortController()
    const f = await fixture(runtime.storage, undefined, { async record() { deadline.abort() } })
    expect(await f.connect().start(f.revision, f.call, deadline.signal)).toMatchObject({ status: "unknown" })
    expect(f.machine.attempts).toBe(0)
  })
})

it("stops a writer wait before publishing a stop observed after cancellation", async () => {
  await runInDurableObject(env.CONVERSATION.getByName("writer-poll-deadline"), async (_, runtime) => {
    const f = await fixture(runtime.storage)
    const writer = f.connect()
    const job = await writer.start(f.revision, f.call)
    expect(await writer.claim(job.requestID, async () => {})).toBe(true)
    const deadline = new AbortController()
    f.host.observe = async () => {
      deadline.abort()
      return { status: "stopped", outcome: "passed" }
    }
    await expect(writer.wait(job.requestID, f.call.sessionID, f.call, deadline.signal)).rejects.toMatchObject({ name: "AbortError" })
    expect(f.machine.publish).toBe(0)
    expect(f.machine.attempts).toBe(1)
  })
})

it("checks ownership before reading the reservation or observing the host", async () => {
  await runInDurableObject(env.CONVERSATION.getByName("native-writer-owner-order"), async (_, runtime) => {
    const f = await fixture(runtime.storage)
    const writer = f.connect()
    const { requestID } = await writer.start(f.revision, f.call)
    let observes = 0
    f.host.observe = async () => { observes++; return { status: "unknown" } }
    const failure = new TypeError("reservation getter")
    Object.defineProperty(f.state, "budgetReservation", { get() { throw failure } })
    await expect(writer.observe(requestID, "other")).rejects.toThrow("Native writer belongs to another operation")
    await expect(writer.observe(requestID, f.call.sessionID)).rejects.toBe(failure)
    expect(observes).toBe(0)
    await expect(writer.reconcile("bad")).rejects.toThrow("Invalid native writer identity")
    await expect(writer.reconcile(crypto.randomUUID())).rejects.toThrow("Native writer job unavailable")
  })
})
