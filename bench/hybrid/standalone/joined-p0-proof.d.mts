export interface JoinedP0Proof {
  scope: string
  baseRevision: string
  binding: Record<string, unknown>
  selection: { operationID: string; parentRevision: string; revisionID: string }
  headAfterAdvance: string
  publication: { operationID: string; generation: number; attempts: number }
  promptDispatches: number
  check: { checker: string; pass: boolean; signed: boolean; tree: string; workspace: string; patch: string }
  codingDecision: JoinedP0Proof["selection"] & {
    approvalSHA256: string; turnID: string
    verdict: string; reviewer: string; grantsAuthority: false; changedCriteriaRefused: true
    changedBytesRefused: true; revokedVerifierRefused: true; historicalRevision: true; historicalVerdict: string
  }
  independentRead: {
    authorized: true; selectedRevision: string; laterRevision: string; originalBytesMatch: true
    foreignDenied: true; revokedDenied: true; wrongScopeDenied: true; deniedRawReads: 0
    authorizedReadsBeforeVerdict: number; noDispatchOrWrite: true
  }
  recovery: {
    status: string; recoveryWrites: number; repeatedStable: boolean; refused: string[]
    settlement: { operationID: string; costUSD: number; date: string; sourceID: string }
    git: { base: string; tree: string; patch: string }
    identityRefusals: string[]; freshProcess: boolean
  }
  fencing: {
    ownerGeneration: number; successorGeneration: number; staleFenceRejected: boolean
    unknownHoldRetained: boolean; unknownEffectRetained: boolean; operationSettled: boolean
    operationRetirement: boolean; unknown: { state: string; reason: string }
  }
  ownership: { before: number; after: number; staleHandleRejected: boolean; seam: string; lifecycleAdapter: string }
  controller: { mapIntegrity: string; keyed: boolean; sequence: number }
  conflict: {
    status: string; candidateRevision: string; parentRevision: string; headRevision: string
    headAfterDiscard: string; candidateMode: number; candidateBytes: string
    writesDuringInspect: number; discardedReplayWrites: number
  }
  disposal: { before: string; after: string; disconnects: number; pendingReceipt: string; lateWriteRefused: boolean }
  review: { candidateMatchesHead: boolean; restoredMatchesHead: boolean; selectedTree: string; restoredTree: string }
  restore: { head: string; objects: number; bytes: number; excludedRejected: number }
  writes: { conflict: number; discard: number; pending: number; recovery: number }
}
export function runJoinedP0Proof(): Promise<JoinedP0Proof>
