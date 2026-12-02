import { constants } from "node:fs"
import { link, lstat, mkdir, open, realpath, unlink } from "node:fs/promises"
import { join, resolve } from "node:path"
import { randomUUID } from "node:crypto"
import { durableCreate } from "./workspace-check-docker"
import { assertNativeWorkspaceWriterIntent, runNativeWorkspaceWriterCheck, verifyNativeWorkspaceWriterResult,
  type NativeWorkspaceWriterInput } from "./native-workspace-writer"
import type { VMCheckResult } from "../bench/hybrid/vm/run"

async function privateDirectory(directory: string) {
  const root = await realpath(directory)
  const info = await lstat(directory)
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077)) {
    throw new Error("Native writer collection needs an owner-only job directory")
  }
  return root
}

async function readPrivateJSON(path: string, limit: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) || info.size > limit) {
      throw new Error("Native writer journal file is invalid or exceeds its limit")
    }
    return JSON.parse(await file.readFile("utf8")) as unknown
  } finally { await file.close() }
}

async function persistResult(root: string, value: VMCheckResult) {
  const file = join(root, ".machine-result-" + randomUUID())
  await durableCreate(root, file, JSON.stringify(value))
  try {
    // The well-known name becomes visible only after the complete result has reached disk.
    await link(file, join(root, "machine-result.json"))
    await syncDirectory(root)
  } finally { await unlink(file) }
}

function isMissing(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "ENOENT"
}

async function recover(root: string, expected: object): Promise<VMCheckResult> {
  const marker = await readPrivateJSON(join(root, "machine-started.json"), 4096)
  if (JSON.stringify(marker) !== JSON.stringify(expected)) throw new Error("Native writer dispatch identity changed")
  try { return await readPrivateJSON(join(root, "machine-result.json"), 8 * 1024 * 1024) as VMCheckResult }
  catch (error) {
    if (isMissing(error)) throw new Error("Native machine outcome unknown. Its dispatch is recorded and its result is unavailable.")
    throw error
  }
}

async function syncDirectory(path: string) {
  const handle = await open(path, "r")
  try { await handle.sync() } finally { await handle.close() }
}

async function jobDirectory(directory: string, requestID: string, mode: "execute" | "recover") {
  const root = await privateDirectory(directory)
  const job = join(root, requestID)
  if (mode === "execute") {
    try { await mkdir(job, { mode: 0o700 }) }
    catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error
    }
    await syncDirectory(root)
  }
  return privateDirectory(job)
}

/** One protected collector root holds the durable launch marker for each request ID. */
export async function collectNativeWriterMachine(directory: string, input: NativeWorkspaceWriterInput, mode: "execute" | "recover") {
  const verified = await assertNativeWorkspaceWriterIntent(input)
  const root = await jobDirectory(directory, verified.request.requestID, mode)
  const marker = { schemaVersion: 1, requestID: verified.request.requestID, machine: verified.identity.identityHash,
    fence: verified.owner.fence, intentSHA256: verified.owner.intentSHA256, snapshotSHA256: verified.snapshot.snapshotSHA256 }
  let result: VMCheckResult
  if (mode === "execute") {
    await durableCreate(root, join(root, "machine-started.json"), JSON.stringify(marker))
    result = await runNativeWorkspaceWriterCheck(input)
    await persistResult(root, result)
  } else if (mode === "recover") {
    result = await recover(root, marker)
  } else throw new Error("Unsupported native writer collection mode")
  const settlement = await verifyNativeWorkspaceWriterResult({ ...input, result })
  return { result, settlement }
}

if (import.meta.main) {
  const [mode, directory, inputFile] = Bun.argv.slice(2)
  if ((mode !== "execute" && mode !== "recover") || !directory || !inputFile) {
    throw new Error("Usage: native-writer-collection.ts execute|recover COLLECTOR_ROOT HANDOFF_FILE")
  }
  const root = await privateDirectory(resolve(directory))
  // The protected handoff is issued by the trusted host and kept outside the guest workspace.
  const input = await readPrivateJSON(resolve(inputFile), 64 * 1024 * 1024) as NativeWorkspaceWriterInput
  const { settlement } = await collectNativeWriterMachine(root, input, mode)
  process.stdout.write(JSON.stringify(settlement) + "\n")
}
