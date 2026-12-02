import { createHash } from "node:crypto"
import { parseWorkspaceCheckRequest, type WorkspaceCheckRequest } from "./workspace-check"

/** Canonical record shared by the Conversation and the private machine verifier. */
export function nativeWriterIntentSHA256(input: {
  expectedRevision: string; candidateRevisionID: string; request: WorkspaceCheckRequest;
  machine: string; snapshotSHA256: string; allowedPaths: readonly string[]
}): string {
  const { expectedRevision, candidateRevisionID, request, machine, snapshotSHA256, allowedPaths } = input
  const record = { expectedRevision, candidateRevisionID, request: parseWorkspaceCheckRequest(request), machine, snapshotSHA256, allowedPaths }
  return createHash("sha256").update(JSON.stringify(record)).digest("hex")
}
