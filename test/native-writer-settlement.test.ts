import { expect, it } from "vitest"
import { nativeWriterIntentSHA256 } from "../src/native-writer-intent"
import { nativeWriterEditsSHA256 } from "../src/native-writer-edits"
import { inspectNativeWriterSettlement, nativeWriterUsageSample, settleNativeWriterProof, validateNativeWriterProof } from "../src/conversation/native-writer-settlement"
import type { NativeWriterJob } from "../src/conversation/turn-native-writer"

function fixture() {
  const jobID = crypto.randomUUID(), input = crypto.randomUUID(), candidate = crypto.randomUUID(), bindingID = crypto.randomUUID()
  const imageID = "sha256:" + "1".repeat(64), machine = "2".repeat(64), digest = "3".repeat(64)
  const request = { requestID: jobID, expectedBindingID: bindingID, commitOID: "a".repeat(40), imageID, timeoutMs: 5000, argv: ["bun", "test"] }
  const job: NativeWriterJob = { requestID: jobID, inputRevision: input, candidateRevision: candidate, paths: ["logo.bin"],
    owner: { turnID: "turn_" + crypto.randomUUID(), sessionID: "ses_fixture", operationID: crypto.randomUUID(), revisionID: input },
    binding: { schemaVersion: 1, bindingID, repository: "https://github.com/example/writer", baseBranch: "main", workingBranch: "work/writer",
      status: "bound", baseCommit: request.commitOID }, request, treeOID: "b".repeat(40), snapshotSHA256: digest }
  const reservation = { jobID, expectedRevision: input, candidateRevisionID: candidate, fence: 1 }
  const edit = { path: "logo.bin", data: [0, 255], executable: false }
  const proof = { identity: { imageID, identityHash: machine }, inputTree: job.treeOID, snapshotSHA256: digest, publication: { ...reservation,
    intentSHA256: nativeWriterIntentSHA256({ ...reservation, request, machine, snapshotSHA256: digest, allowedPaths: job.paths }),
    edits: [edit], editsSHA256: nativeWriterEditsSHA256([{ path: "logo.bin", data: Uint8Array.of(0, 255), executable: false }]),
    verifiedStopEvidence: { ...reservation, verified: true, vmStarted: true, qemuStopped: true, cleanupConfirmed: true, identitySHA256: "4".repeat(64) } } }
  const operations: string[] = []
  const payloads: unknown[] = []
  const responses = { value: {} as Record<string, unknown> }
  async function post(operation: string, payload: unknown) { operations.push(operation); payloads.push(payload); return responses.value }
  return { job, proof, edit, operations, payloads, post, responses }
}

it("rejects a changed output path, grant or machine stop witness before calling Stow", async () => {
  const f = fixture()
  f.edit.path = "secrets.bin"
  await expect(settleNativeWriterProof({ ...f, decision: "publish" })).rejects.toThrow("outside")
  f.job.paths.push("secrets.bin")
  await expect(settleNativeWriterProof({ ...f, decision: "publish" })).rejects.toThrow("reservation")
  f.job.paths.pop()
  f.proof.publication.verifiedStopEvidence.cleanupConfirmed = false
  await expect(settleNativeWriterProof({ ...f, decision: "discard" })).rejects.toThrow("stop proof")
  expect(f.operations).toEqual([])
})

it("requires the matching Stow parent and candidate and sends no edits when discarding", async () => {
  const f = fixture()
  f.responses.value = { status: "committed", revisionID: f.job.candidateRevision, parentRevision: crypto.randomUUID() }
  expect(await settleNativeWriterProof({ ...f, decision: "publish" })).toEqual({ status: "unknown" })
  f.responses.value.parentRevision = f.job.inputRevision
  expect(await settleNativeWriterProof({ ...f, decision: "publish" })).toEqual({ status: "published", revisionID: f.job.candidateRevision })
  expect((f.payloads.at(-1) as { edits: Array<{ data: unknown }> }).edits[0]?.data).toEqual(new Uint8Array([0, 255]))
  const discard = await settleNativeWriterProof({ ...f, decision: "discard", async post(operation, payload) {
    expect(operation).toBe("workspace-abort-native-writer")
    expect(payload).not.toHaveProperty("edits")
    return { status: "failed", parentRevision: f.job.inputRevision, candidateRevision: f.job.candidateRevision,
      identitySHA256: f.proof.publication.verifiedStopEvidence.identitySHA256 }
  } })
  expect(discard).toEqual({ status: "discarded" })
})

it("only replays a durable Stow decision that matches the authority's recorded choice", async () => {
  const f = fixture()
  f.responses.value = { status: "publishing" }
  expect(await inspectNativeWriterSettlement({ ...f, decision: "publish" })).toEqual({ status: "settling", decision: "publish" })
  expect(await inspectNativeWriterSettlement({ ...f, decision: "discard" })).toEqual({ status: "unknown" })
  f.responses.value = { status: "stopped" }
  expect(await inspectNativeWriterSettlement({ ...f, decision: "publish" })).toEqual({ status: "stopped", outcome: "passed" })
  expect(f.operations).toEqual(Array(3).fill("workspace-inspect-native-writer"))
})

it("accepts the production collector's wrapped settlement and meters only verified timings", async () => {
  const f = fixture()
  const wrapped = { status: "publish", facts: { identity: f.proof.identity, inputTree: f.job.treeOID,
    snapshotSHA256: f.job.snapshotSHA256, startedAt: "2026-12-02T12:00:00.000Z", stoppedAt: "2026-12-02T12:00:02.500Z" },
  publication: f.proof.publication, changesSHA256: "5".repeat(64) }
  expect(validateNativeWriterProof(f.job, wrapped)).toBe("passed")
  expect(nativeWriterUsageSample(f.job, wrapped, f.proof.identity.identityHash)).toEqual({ state: "measured",
    startedAt: Date.parse("2026-12-02T12:00:00.000Z"), stoppedAt: Date.parse("2026-12-02T12:00:02.500Z"),
    machineIdentitySHA256: f.proof.identity.identityHash, receiptSHA256: "4".repeat(64) })
  const legacy = { ...wrapped, facts: { identity: f.proof.identity, inputTree: f.job.treeOID, snapshotSHA256: f.job.snapshotSHA256 } }
  expect(validateNativeWriterProof(f.job, legacy)).toBe("passed")
  expect(nativeWriterUsageSample(f.job, legacy, f.proof.identity.identityHash)).toBeUndefined()
  f.responses.value = { status: "committed", revisionID: f.job.candidateRevision, parentRevision: f.job.inputRevision }
  expect(await settleNativeWriterProof({ ...f, proof: legacy, decision: "publish" })).toEqual({
    status: "published", revisionID: f.job.candidateRevision,
  })
  expect(() => nativeWriterUsageSample(f.job, wrapped, "6".repeat(64))).toThrow("meter identity")
  expect(() => nativeWriterUsageSample(f.job, { ...wrapped, facts: { ...wrapped.facts, startedAt: "not-a-time" } },
    f.proof.identity.identityHash)).toThrow("timing evidence")
  expect(() => nativeWriterUsageSample(f.job, { ...wrapped, facts: { ...legacy.facts,
    startedAt: wrapped.facts.startedAt } }, f.proof.identity.identityHash)).toThrow("incomplete")
  expect(() => nativeWriterUsageSample(f.job, { ...wrapped, facts: { ...wrapped.facts, stoppedAt: null } },
    f.proof.identity.identityHash)).toThrow("timing evidence")
  expect(() => nativeWriterUsageSample(f.job, { ...wrapped, facts: { ...wrapped.facts,
    stoppedAt: wrapped.facts.startedAt } }, f.proof.identity.identityHash)).not.toThrow()
  expect(() => nativeWriterUsageSample(f.job, { ...wrapped, facts: { ...wrapped.facts,
    stoppedAt: new Date(Date.parse(wrapped.facts.startedAt) - 1).toISOString() } }, f.proof.identity.identityHash)).toThrow("precedes")
})

it("requires exact-change proof binding and refuses metadata, symlink, escape and size policy before Stow", async () => {
  const f = fixture()
  const changed = { ...f.proof, publication: { ...f.proof.publication, editsSHA256: "0".repeat(64) } }
  await expect(settleNativeWriterProof({ ...f, proof: changed, decision: "publish" })).rejects.toThrow("exact-change digest")
  const missing = { ...f.proof, publication: { ...f.proof.publication } }
  delete (missing.publication as Partial<typeof missing.publication>).editsSHA256
  expect(() => validateNativeWriterProof(f.job, missing)).toThrow("exact-change digest")
  await expect(settleNativeWriterProof({ ...f, proof: missing, decision: "discard" })).rejects.toThrow("exact-change digest")
  const metadata = { ...f.proof, publication: { ...f.proof.publication,
    edits: [{ ...f.edit, mode: 493 }] } }
  await expect(settleNativeWriterProof({ ...f, proof: metadata, decision: "publish" })).rejects.toThrow("Invalid native file output")
  const symlink = { ...f.proof, publication: { ...f.proof.publication,
    edits: [{ ...f.edit, symlink: true }] } }
  await expect(settleNativeWriterProof({ ...f, proof: symlink, decision: "publish" })).rejects.toThrow("Invalid native file output")
  const escaped = { ...f.proof, publication: { ...f.proof.publication,
    edits: [{ ...f.edit, path: "../outside.bin" }] } }
  await expect(settleNativeWriterProof({ ...f, proof: escaped, decision: "publish" })).rejects.toThrow("unsafe")
  const oversized = { ...f.proof, publication: { ...f.proof.publication,
    edits: [{ ...f.edit, data: new Array(256 * 1024 + 1).fill(0) }] } }
  await expect(settleNativeWriterProof({ ...f, proof: oversized, decision: "publish" })).rejects.toThrow("per-file byte limit")
  const failed = { status: "failed", identity: f.proof.identity, inputTree: f.job.treeOID, snapshotSHA256: f.job.snapshotSHA256, reason: "failed",
    failure: { ...f.proof.publication, outcome: "failed", edits: undefined, editsSHA256: undefined } }
  expect(validateNativeWriterProof(f.job, failed)).toBe("failed")
  const missingReason = { ...failed, reason: undefined }
  expect(() => validateNativeWriterProof(f.job, missingReason)).toThrow("failure reason")
  expect(f.operations).toEqual([])
})
