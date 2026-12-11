import { constants } from "node:fs"
import { open } from "node:fs/promises"
import { join } from "node:path"
import type { WorkspaceCheckLocalReceipt } from "../src/workspace-check"
import { verifyWorkspaceCheckSnapshot, WORKSPACE_CHECK_SNAPSHOT_LIMITS } from "../src/workspace-check-snapshot"
import {
  isWorkspaceOfflineSetup, workspaceOfflineSetupInputs,
} from "../src/workspace-offline-setup"
import { workspaceOfflineSetupEvidence } from "../src/workspace-offline-setup-report"

async function readSavedSnapshot(directory: string) {
  const file = await open(join(directory, "snapshot.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    const limit = WORKSPACE_CHECK_SNAPSHOT_LIMITS.wireBytes
    if (!info.isFile() || (info.mode & 0o077) || info.size > limit) throw new Error("Setup evidence source unavailable")
    const bytes = await file.readFile()
    if (bytes.byteLength > limit) throw new Error("Setup evidence source is too large")
    return JSON.parse(bytes.toString("utf8")) as unknown
  } finally { await file.close() }
}

/** Local evidence binds the receipt to the exact inputs saved before collection. */
export async function readOfflineSetupEvidence(directory: string, receipt: WorkspaceCheckLocalReceipt) {
  if (!isWorkspaceOfflineSetup(receipt.request.argv) || receipt.machineExecution) throw new Error("Unsupported setup receipt")
  const snapshot = await verifyWorkspaceCheckSnapshot(await readSavedSnapshot(directory))
  if (snapshot.snapshotSHA256 !== receipt.sourceSHA256 || snapshot.commit !== receipt.request.commitOID ||
    snapshot.tree !== receipt.treeOID || JSON.stringify(snapshot.workspaceRepository) !== JSON.stringify(receipt.binding)) {
    throw new Error("Setup evidence does not match its receipt")
  }
  const inputs = await workspaceOfflineSetupInputs(snapshot)
  return workspaceOfflineSetupEvidence(inputs)
}
