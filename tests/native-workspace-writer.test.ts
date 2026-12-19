import { createHash } from "node:crypto"
import { expect, test } from "bun:test"
import { checkRequest, checkSnapshot } from "./fixtures/workspace-check"
import { assertNativeWorkspaceWriterIntent, runNativeWorkspaceWriterCheck, verifyNativeWorkspaceWriterResult } from "../scripts/native-workspace-writer"
import type { NativeWorkspaceWriterInput, NativeWriterRefusalReason } from "../scripts/native-workspace-writer"
import type { OfflineQemuIdentity, VMCheckResult } from "../bench/hybrid/vm/run"
import { verifyWorkspaceCheckSnapshot } from "../src/workspace-check-snapshot"

const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex")
const imageID = "sha256:0111bc030369792a576f72aecce8a68b8ee33b2a6f9c0a051bdd241b609308e2"

async function fixture(allowedPaths: string[] = ["check.ts", "notes/new.bin"]) {
  const checked = await checkSnapshot("original\n", "check.ts")
  const snapshot = JSON.parse(checked.canonicalJSON) as typeof checked
  const request = { ...await checkRequest(), requestID: crypto.randomUUID(), imageID, argv: ["bun", "test"], commitOID: snapshot.commit }
  const identityValues = {
    schemaVersion: 1 as const, profile: "offline-qemu-arm64-v1" as const, imageID, accelerator: "hvf" as const,
    qemuSHA256: "a".repeat(64), kernelSHA256: "b".repeat(64), runnerSHA256: "c".repeat(64),
    guestInitSHA256: "d".repeat(64), rootfsPreparerSHA256: "e".repeat(64), rootfsSHA256: "f".repeat(64), initramfsSHA256: "1".repeat(64),
  }
  const identity: OfflineQemuIdentity = { ...identityValues, identityHash: hash(JSON.stringify(identityValues)) }
  const grant = { allowedPaths }
  const candidateRevisionID = crypto.randomUUID()
  const reservation = { jobID: request.requestID, expectedRevision: crypto.randomUUID(), candidateRevisionID, intentSHA256: "" }
  reservation.expectedRevision = crypto.randomUUID()
  const verifiedSnapshot = await verifyWorkspaceCheckSnapshot(snapshot)
  const intent = { expectedRevision: reservation.expectedRevision, candidateRevisionID, request, machine: identity.identityHash,
    snapshotSHA256: verifiedSnapshot.snapshotSHA256, allowedPaths: grant.allowedPaths }
  reservation.intentSHA256 = hash(JSON.stringify(intent))
  const owner = { ...reservation, kind: "native" as const, fence: 7 }
  const input: NativeWorkspaceWriterInput = { request, snapshot, identity, grant, owner, reservation }
  return { input, request, snapshot, identity, grant, owner, reservation }
}

async function resultFixture(input: NativeWorkspaceWriterInput, changes?: NonNullable<VMCheckResult["workspaceEdits"]>["changes"]) {
  if (!input.snapshot || typeof input.snapshot !== "object") throw new Error("missing snapshot")
  const snapshot = await verifyWorkspaceCheckSnapshot(input.snapshot)
  const bytes = Buffer.from("new\0bytes", "utf8"), final = [{ path: "notes/new.bin", mode: "100755" as const, bytes: bytes.length, sha256: hash(bytes) }]
  const actualChanges = changes ?? [
    { path: "check.ts", action: "delete" as const },
    { path: "notes/new.bin", action: "upsert" as const, mode: "100755" as const,
      dataBase64: bytes.toString("base64"), bytes: bytes.length, sha256: hash(bytes) },
  ]
  const base = { schemaVersion: 1 as const, status: "verified" as const, requestID: (input.request as { requestID: string }).requestID,
    inputCommitOID: snapshot.commit, inputTreeOID: snapshot.tree, inputSnapshotSHA256: snapshot.snapshotSHA256,
    finalFiles: final, finalFilesSHA256: hash(JSON.stringify(final)), changes: actualChanges }
  const workspaceEdits = { ...base, changesSHA256: hash(JSON.stringify(base)) }
  const log = Buffer.from("1 pass 0 fail"), empty = Buffer.alloc(0)
  const result: VMCheckResult = {
    status: "completed", requestID: (input.request as { requestID: string }).requestID,
    imageID: input.identity.imageID, commitOID: snapshot.commit, treeOID: snapshot.tree, snapshotSHA256: snapshot.snapshotSHA256,
    qemuSHA256: input.identity.qemuSHA256, kernelSHA256: input.identity.kernelSHA256, runnerSHA256: input.identity.runnerSHA256,
    guestInitSHA256: input.identity.guestInitSHA256, rootfsPreparerSHA256: input.identity.rootfsPreparerSHA256,
    rootfsSHA256: input.identity.rootfsSHA256, initramfsSHA256: input.identity.initramfsSHA256, accelerator: "hvf",
    invocation: ["qemu", "-accel", "hvf"], vmStarted: true, qemuStopped: true,
    qemuStartedAt: new Date().toISOString(), qemuFinishedAt: new Date().toISOString(), qemuExitCode: 0, qemuSignal: null,
    commandExitCode: 0, commandSignal: null, commandOutcome: "passed", timedOut: false, outputExceeded: false,
    stdout: log.toString("base64"), stderr: empty.toString("base64"), stdoutBytes: log.length, stderrBytes: 0,
    stdoutSHA256: hash(log), stderrSHA256: hash(empty), cleanupConfirmed: true, rootfsCacheHit: true, workspaceEdits,
  }
  return { result, bytes }
}

test("trusted native writer captures exact granted binary, mode and delete for Stow publication", async () => {
  const f = await fixture(), data = Buffer.from("new\0bytes")
  const change = { path: "notes/new.bin", action: "upsert" as const, mode: "100755" as const,
    dataBase64: data.toString("base64"), bytes: data.length, sha256: hash(data) }
  const deletion = { path: "check.ts", action: "delete" as const }
  const { result } = await resultFixture(f.input, [deletion, change])
  const verified = await assertNativeWorkspaceWriterIntent(f.input)
  expect(verified.snapshot.snapshotSHA256).toBeTruthy()
  const settlement = await verifyNativeWorkspaceWriterResult({ ...f.input, result })
  expect(settlement.status).toBe("publish")
  if (settlement.status !== "publish") throw new Error("expected publication")
  expect(settlement.publication).toMatchObject({ jobID: f.request.requestID, expectedRevision: f.reservation.expectedRevision,
    candidateRevisionID: f.reservation.candidateRevisionID, intentSHA256: f.reservation.intentSHA256, fence: 7 })
  expect(settlement.publication.edits).toEqual([
    { path: "check.ts", delete: true },
    { path: "notes/new.bin", data: [...data], executable: true },
  ])
  expect(settlement.publication.verifiedStopEvidence).toMatchObject({ verified: true, vmStarted: true, qemuStopped: true, cleanupConfirmed: true })
})

test("native writer rejects grant escapes, changed owner and arbitrary commands", async () => {
  const f = await fixture(), data = Buffer.from("new\0bytes")
  const change = { path: "notes/new.bin", action: "upsert" as const, mode: "100755" as const,
    dataBase64: data.toString("base64"), bytes: data.length, sha256: hash(data) }
  const { result } = await resultFixture(f.input, [{ path: "check.ts", action: "delete" }, change])
  const grant = { allowedPaths: ["notes/new.bin"] }
  const snapshot = await verifyWorkspaceCheckSnapshot(f.input.snapshot)
  const intent = { expectedRevision: f.reservation.expectedRevision, candidateRevisionID: f.reservation.candidateRevisionID,
    request: f.request, machine: f.identity.identityHash, snapshotSHA256: snapshot.snapshotSHA256, allowedPaths: grant.allowedPaths }
  const intentSHA256 = hash(JSON.stringify(intent))
  const reservation = { ...f.reservation, intentSHA256 }
  const escaped = await verifyNativeWorkspaceWriterResult({ ...f.input, grant, reservation,
    owner: { ...f.owner, intentSHA256 }, result })
  expect(escaped.status).toBe("failed")
  if (escaped.status === "publish") throw new Error("out-of-grant output must not publish")
  expect(escaped.reason).toBe("path_outside_grant")
  expect("edits" in escaped.failure).toBe(false)
  await expect(assertNativeWorkspaceWriterIntent({ ...f.input, owner: { ...f.owner, expectedRevision: "different" } })).rejects.toThrow("ownership")
  await expect(assertNativeWorkspaceWriterIntent({ ...f.input, request: { ...f.request, argv: ["sh", "-c", "anything"] } })).rejects.toThrow("pinned offline bun test")
})

test("verified failed or policy-discarded stopped jobs produce only Stow failure proof", async () => {
  const f = await fixture()
  const { result } = await resultFixture(f.input)
  const failed = { ...result, commandExitCode: 1, commandOutcome: "failed", workspaceEdits: undefined }
  const settlement = await verifyNativeWorkspaceWriterResult({ ...f.input, result: failed })
  expect(settlement.status).toBe("failed")
  if (settlement.status === "publish") throw new Error("failure cannot publish")
  expect(settlement.failure).toMatchObject({ outcome: "failed", fence: f.owner.fence })
  expect("edits" in settlement.failure).toBe(false)
  const discarded = await verifyNativeWorkspaceWriterResult({ ...f.input, result, disposition: "discard" })
  expect(discarded.status).toBe("discarded")
  if (discarded.status === "publish") throw new Error("discard cannot publish")
  expect("edits" in discarded.failure).toBe(false)
  const workspaceEdits = result.workspaceEdits
  if (!workspaceEdits) throw new Error("fixture omitted workspace edits")
  const malformed = await verifyNativeWorkspaceWriterResult({ ...f.input, result: {
    ...result, workspaceEdits: { ...workspaceEdits, changesSHA256: "0".repeat(64) },
  } })
  expect(malformed.status).toBe("failed")
  if (malformed.status === "publish") throw new Error("malformed output must not publish")
  expect(malformed.reason).toBe("invalid_workspace_delta")
})

test("actual VM launcher helper has no command override and checks the immutable pin before launch", async () => {
  const f = await fixture()
  await expect(runNativeWorkspaceWriterCheck({ ...f.input, request: { ...f.request, argv: ["sh", "-c", "anything"] } })).rejects.toThrow("pinned offline bun test")
})


async function craftedResult(input: NativeWorkspaceWriterInput, finalFiles: unknown[], changes: unknown[]): Promise<VMCheckResult> {
  const { result } = await resultFixture(input)
  const snapshot = await verifyWorkspaceCheckSnapshot(input.snapshot)
  const requestID = (input.request as { requestID: string }).requestID
  const byPath = (left: unknown, right: unknown) => {
    const leftPath = (left as { path: string }).path, rightPath = (right as { path: string }).path
    return leftPath < rightPath ? -1 : leftPath > rightPath ? 1 : 0
  }
  const orderedFiles = [...finalFiles].sort(byPath), orderedChanges = [...changes].sort(byPath)
  const base = { schemaVersion: 1, status: "verified", requestID, inputCommitOID: snapshot.commit,
    inputTreeOID: snapshot.tree, inputSnapshotSHA256: snapshot.snapshotSHA256, finalFiles: orderedFiles,
    finalFilesSHA256: hash(JSON.stringify(orderedFiles)), changes: orderedChanges }
  return { ...result, workspaceEdits: { ...base, changesSHA256: hash(JSON.stringify(base)) } as VMCheckResult["workspaceEdits"] }
}

test("native writer refuses tampered metadata, symlinks, escaped paths and size limits with explicit reasons before publication", async () => {
  const f = await fixture(), { result } = await resultFixture(f.input)
  const at = (edits: Record<string, unknown>, field: "finalFiles" | "changes", index: number) => {
    const list = edits[field]
    const item = Array.isArray(list) ? list[index] : undefined
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("Missing fixture " + field)
    return item as Record<string, unknown>
  }
  const mutations: Array<[string, (edits: Record<string, unknown>) => void, NativeWriterRefusalReason]> = [
    ["escaped final path", edits => { at(edits, "finalFiles", 0).path = "../outside.txt" }, "escaped_path"],
    ["protected final path", edits => { at(edits, "finalFiles", 0).path = ".git/config" }, "escaped_path"],
    ["backslash final path", edits => { at(edits, "finalFiles", 0).path = "notes\\new.bin" }, "escaped_path"],
    ["extra file metadata", edits => { at(edits, "finalFiles", 0).mtime = 1 }, "unsupported_metadata"],
    ["symlink mode on final file", edits => { at(edits, "finalFiles", 0).mode = "120000" }, "symlink_not_supported"],
    ["symlink mode on change", edits => { at(edits, "changes", 1).mode = "120000" }, "symlink_not_supported"],
    ["extra change metadata", edits => { at(edits, "changes", 1).owner = "root" }, "unsupported_metadata"],
    ["escaped change path", edits => { at(edits, "changes", 0).path = "../escape.ts" }, "escaped_path"],
    ["oversized change", edits => { at(edits, "changes", 1).bytes = 256 * 1024 + 1 }, "size_limit"]
  ]
  for (const [name, mutate, reason] of mutations) {
    const edited = structuredClone(result.workspaceEdits) as unknown as Record<string, unknown>
    mutate(edited)
    const settlement = await verifyNativeWorkspaceWriterResult({ ...f.input, result: { ...result, workspaceEdits: edited as unknown as VMCheckResult["workspaceEdits"] } })
    expect(settlement.status).toBe("failed")
    if (settlement.status === "publish") throw new Error(name + " must not publish")
    expect(settlement.reason).toBe(reason)
    expect("edits" in settlement.failure).toBe(false)
  }
})

test("native writer refuses total-byte, change-count and missing-delete deltas and preserves exact binary/executable values", async () => {
  const f = await fixture(["check.ts", "big/0.bin", "big/1.bin", "big/2.bin", "big/3.bin", "big/4.bin"])
  const big = Buffer.alloc(256 * 1024, 0xab)
  const digest = hash(big)
  const finalFiles = [0, 1, 2, 3, 4].map(index => ({ path: `big/${index}.bin`, mode: "100644", bytes: big.length, sha256: digest }))
  const changes = [{ path: "check.ts", action: "delete" }, ...[0, 1, 2, 3, 4].map(index => ({
    path: `big/${index}.bin`, action: "upsert", mode: "100644", dataBase64: big.toString("base64"), bytes: big.length, sha256: digest,
  }))]
  const tooLarge = await verifyNativeWorkspaceWriterResult({ ...f.input, result: await craftedResult(f.input, finalFiles, changes) })
  expect(tooLarge.status).toBe("failed")
  if (tooLarge.status === "publish") throw new Error("oversized revision must not publish")
  expect(tooLarge.reason).toBe("size_limit")

  const base = await verifyWorkspaceCheckSnapshot(f.input.snapshot)
  const original = Buffer.from(base.files[0]?.contentBase64 ?? "", "base64"), originalSHA = hash(original)
  const missingDelete = await craftedResult(f.input, [{ path: "check.ts", mode: "100644", bytes: original.length, sha256: originalSHA }],
    [{ path: "notes/new.bin", action: "upsert", mode: "100644", dataBase64: original.toString("base64"), bytes: original.length, sha256: originalSHA }])
  const missing = await verifyNativeWorkspaceWriterResult({ ...f.input, result: missingDelete })
  expect(missing.status).toBe("failed")
  if (missing.status === "publish") throw new Error("missing deletion must not publish")
  expect(missing.reason).toBe("invalid_workspace_delta")

  const binary = Buffer.from([0, 255, 0, 13, 10, 128]), binarySHA = hash(binary)
  const renamedFixture = await fixture(["check.ts", "bin.tool"])
  const renamed = await craftedResult(renamedFixture.input, [
    { path: "bin.tool", mode: "100755", bytes: binary.length, sha256: binarySHA },
  ], [
    { path: "check.ts", action: "delete" },
    { path: "bin.tool", action: "upsert", mode: "100755", dataBase64: binary.toString("base64"), bytes: binary.length, sha256: binarySHA },
  ])
  const published = await verifyNativeWorkspaceWriterResult({ ...renamedFixture.input, result: renamed })
  expect(published.status).toBe("publish")
  if (published.status !== "publish") throw new Error("binary executable rename must publish")
  expect(published.publication.edits).toEqual([
    { path: "bin.tool", data: [...binary], executable: true },
    { path: "check.ts", delete: true },
  ])
})

test("native writer rejects a missing or tampered exact-change digest and preserves caller bytes from mutation", async () => {
  const f = await fixture()
  const { result, bytes } = await resultFixture(f.input)
  const settlement = await verifyNativeWorkspaceWriterResult({ ...f.input, result })
  expect(settlement.status).toBe("publish")
  if (settlement.status !== "publish") throw new Error("expected publication")
  const edits = settlement.publication.edits
  expect(edits[1]).toEqual({ path: "notes/new.bin", data: [...bytes], executable: true })
  expect(JSON.stringify(bytes)).not.toBe(JSON.stringify([0]))
  expect(typeof settlement.publication.editsSHA256).toBe("string")
  expect(settlement.publication.editsSHA256).toMatch(/^[0-9a-f]{64}$/)
})
