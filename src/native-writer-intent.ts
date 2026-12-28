import { policyBackend as backend } from "./blood/api-policy"
import { WorkspaceCheckValidationError, type WorkspaceCheckRequest } from "./workspace-check"

type IntentResult = { ok: true; value: string } | { ok: false }

/** Canonical record shared by the Conversation and the private machine verifier. */
export function nativeWriterIntentSHA256(input: {
  expectedRevision: string; candidateRevisionID: string; request: WorkspaceCheckRequest;
  machine: string; snapshotSHA256: string; allowedPaths: readonly string[]
}): string {
  const result = backend.nativeWriterIntentSha256<IntentResult>(input)
  if (!result.ok) throw new WorkspaceCheckValidationError()
  return result.value
}
