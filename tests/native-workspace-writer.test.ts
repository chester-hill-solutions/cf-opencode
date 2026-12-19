import { createHash } from "node:crypto"
import { expect, test } from "bun:test"
import { checkRequest, checkSnapshot } from "./fixtures/workspace-check"
import { assertNativeWorkspaceWriterIntent, runNativeWorkspaceWriterCheck, verifyNativeWorkspaceWriterResult } from "../scripts/native-workspace-writer"
import type { NativeWorkspaceWriterInput, NativeWriterRefusalReason } from "../scripts/native-workspace-writer"
import type { OfflineQemuIdentity, VMCheckResult } from "../bench/hybrid/vm/run"
import { verifyWorkspaceCheckSnapshot } from "../src/workspace-check-snapshot"
import { nativeWriterEditsSHA256, normalizeNativeWriterEdits } from "../src/native-writer-edits"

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

test("native writer reports a guest export refusal (symlink/hardlink/mode/oversize) as workspace_export_refused without publication", async () => {
  const f = await fixture()
  const { result } = await resultFixture(f.input)
  const refused = { ...result, status: "vm_error" as const, commandExitCode: null,
    commandOutcome: "guest_error" as const, error: "workspace export failed closed", workspaceEdits: undefined }
  const settlement = await verifyNativeWorkspaceWriterResult({ ...f.input, result: refused })
  expect(settlement.status).toBe("failed")
  if (settlement.status === "publish") throw new Error("refused guest export must not publish")
  expect(settlement.reason).toBe("workspace_export_refused")
  expect(settlement.failure.outcome).toBe("failed")
  expect("edits" in settlement.failure).toBe(false)
  const generic = await verifyNativeWorkspaceWriterResult({ ...f.input, result: { ...refused, error: "checker process launch failed" } })
  expect(generic.status).toBe("failed")
  if (generic.status === "publish") throw new Error("generic guest error must not publish")
  expect(generic.reason).toBe("failed")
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
  const manyPaths = ["check.ts", ...Array.from({ length: 33 }, (_, index) => `many/${index}.txt`)]
  const manyFixture = await fixture(manyPaths)
  const tiny = "x", tinySHA = hash(tiny)
  const manyFiles = Array.from({ length: 33 }, (_, index) => ({ path: `many/${index}.txt`, mode: "100644", bytes: 1, sha256: tinySHA }))
  const manyChanges = [{ path: "check.ts", action: "delete" }, ...Array.from({ length: 33 }, (_, index) => ({
    path: `many/${index}.txt`, action: "upsert", mode: "100644", dataBase64: Buffer.from(tiny).toString("base64"), bytes: 1, sha256: tinySHA,
  }))]
  const tooMany = await verifyNativeWorkspaceWriterResult({ ...manyFixture.input,
    result: await craftedResult(manyFixture.input, manyFiles, manyChanges) })
  expect(tooMany.status).toBe("failed")
  if (tooMany.status === "publish") throw new Error("over-limit change count must not publish")
  expect(tooMany.reason).toBe("size_limit")
  expect("edits" in tooMany.failure).toBe(false)

  const collisionFixture = await fixture(["check.ts", "check.ts/child"])
  const one = Buffer.from("x"), oneSHA = hash(one)
  const collision = await verifyNativeWorkspaceWriterResult({ ...collisionFixture.input, result: await craftedResult(
    collisionFixture.input,
    [{ path: "check.ts/child", mode: "100644", bytes: 1, sha256: oneSHA }],
    [{ path: "check.ts", action: "delete" },
      { path: "check.ts/child", action: "upsert", mode: "100644", dataBase64: one.toString("base64"), bytes: 1, sha256: oneSHA }],
  ) })
  expect(collision.status).toBe("failed")
  if (collision.status === "publish") throw new Error("contract-colliding change set must not publish")
  expect(collision.reason).toBe("invalid_workspace_delta")
  expect("edits" in collision.failure).toBe(false)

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

test("native writer binds exact edits to a canonical editsSHA256 digest without mutating captured bytes", async () => {
  const f = await fixture()
  const { result, bytes } = await resultFixture(f.input)
  const original = Buffer.from(bytes)
  const settlement = await verifyNativeWorkspaceWriterResult({ ...f.input, result })
  expect(settlement.status).toBe("publish")
  if (settlement.status !== "publish") throw new Error("expected publication")
  const edits = settlement.publication.edits
  expect(edits[1]).toEqual({ path: "notes/new.bin", data: [...bytes], executable: true })
  expect(bytes.equals(original)).toBe(true)
  expect(settlement.publication.editsSHA256).toMatch(/^[0-9a-f]{64}$/)
  expect(settlement.publication.editsSHA256).toBe(normalizeNativeWriterEdits(f.input.grant.allowedPaths, edits).editsSHA256)
  if (!result.workspaceEdits) throw new Error("expected verified workspace edits")
  expect(settlement.changesSHA256).toBe(result.workspaceEdits.changesSHA256)
})

test("exact-change digest is deterministic across edit order and byte representation and changes on content, mode, path or delete", async () => {
  const paths = ["bin/a.bin", "bin/b.bin", "bin/c.bin", "bin/z.bin"]
  const first = normalizeNativeWriterEdits(paths, [
    { path: "bin/a.bin", data: [0, 255, 13], executable: true },
    { path: "bin/b.bin", delete: true },
    { path: "bin/c.bin", data: Uint8Array.of(1, 2, 3), executable: false },
  ])
  const reordered = normalizeNativeWriterEdits(paths, [
    { path: "bin/c.bin", data: [1, 2, 3], executable: false },
    { path: "bin/b.bin", delete: true },
    { path: "bin/a.bin", data: Uint8Array.of(0, 255, 13), executable: true },
  ])
  expect(reordered.editsSHA256).toBe(first.editsSHA256)
  expect(nativeWriterEditsSHA256(first.edits)).toBe(first.editsSHA256)
  expect(first.edits[0]).toMatchObject({ path: "bin/a.bin", executable: true })
  const content = normalizeNativeWriterEdits(paths, [
    { path: "bin/a.bin", data: [0, 255, 12], executable: true },
    { path: "bin/b.bin", delete: true },
    { path: "bin/c.bin", data: [1, 2, 3], executable: false },
  ])
  const mode = normalizeNativeWriterEdits(paths, [
    { path: "bin/a.bin", data: [0, 255, 13], executable: false },
    { path: "bin/b.bin", delete: true },
    { path: "bin/c.bin", data: [1, 2, 3], executable: false },
  ])
  const path = normalizeNativeWriterEdits(paths, [
    { path: "bin/z.bin", data: [0, 255, 13], executable: true },
    { path: "bin/b.bin", delete: true },
    { path: "bin/c.bin", data: [1, 2, 3], executable: false },
  ])
  const deleted = normalizeNativeWriterEdits(paths, [
    { path: "bin/a.bin", data: [0, 255, 13], executable: true },
    { path: "bin/b.bin", data: [0, 255, 13], executable: true },
    { path: "bin/c.bin", data: [1, 2, 3], executable: false },
  ])
  expect(new Set([first, content, mode, path, deleted].map(item => item.editsSHA256)).size).toBe(5)
})
