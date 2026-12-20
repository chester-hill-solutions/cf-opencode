import { expect, test } from "bun:test"
import { runJoinedP0Proof } from "../bench/hybrid/standalone/joined-p0-proof.mjs"

test("joins approved turn, Stow selection, Git check, fencing, conflict/discard and restore locally", async () => {
  const proof = await runJoinedP0Proof()
  expect(proof.scope).toContain("synthetic local joined fixture only")
  expect(proof.binding).toMatchObject({
    objectiveID: expect.any(String),
    objectiveRevision: 1,
    repository: "https://github.com/example/objective-pilot",
    target: "contract",
  })
  expect(proof.binding.bindingSHA256).toMatch(/^[0-9a-f]{64}$/)
  expect(proof.selection.operationID).toBe(`${proof.binding.turnID}:patch_contract`)
  expect(proof.promptDispatches).toBe(1)
  expect(proof.publication).toMatchObject({ operationID: proof.selection.operationID, attempts: 1 })
  expect(proof.publication.generation).toBeGreaterThan(0)
  expect(proof.selection.parentRevision).not.toBe(proof.selection.revisionID)
  expect(proof.headAfterAdvance).not.toBe(proof.selection.revisionID)

  // #695: independent Git/Stow check, original identity recovery, substitution refusal.
  expect(proof.check).toMatchObject({ pass: true, signed: true })
  expect(proof.check.tree).toBe(proof.review.selectedTree)
  // WP-08/09: decide independently from the exact signed coding receipt
  // recovered from the cold retained operation, not a detached fixture.
  expect(proof.codingDecision).toMatchObject({
    ...proof.selection, approvalSHA256: proof.binding.approvalSHA256, turnID: proof.binding.turnID,
    verdict: "accept", reviewer: "fixture-independent-verifier", grantsAuthority: false,
    changedCriteriaRefused: true, changedBytesRefused: true, revokedVerifierRefused: true,
    historicalRevision: true, historicalVerdict: "accept",
  })
  expect(proof.independentRead).toMatchObject({
    authorized: true, selectedRevision: proof.selection.revisionID, laterRevision: proof.headAfterAdvance,
    originalBytesMatch: true, foreignDenied: true, revokedDenied: true, wrongScopeDenied: true,
    deniedRawReads: 0, authorizedReadsBeforeVerdict: 1, noDispatchOrWrite: true,
  })
  expect(proof.recovery).toMatchObject({
    status: "committed", recoveryWrites: 0, repeatedStable: true, freshProcess: true,
  })
  expect(proof.recovery.git).toEqual({
    base: proof.baseRevision, tree: proof.check.tree, patch: proof.check.patch,
  })
  expect(proof.recovery.settlement).toEqual({
    operationID: proof.selection.operationID, sourceID: proof.selection.operationID,
    costUSD: 0.00006, date: "2026-12-18",
  })
  expect(proof.recovery.refused).toEqual(expect.arrayContaining([
    "same-bytes-substitution", "wrong-operation", "wrong-parent",
    "changed-turn", "changed-objective", "changed-approval", "changed-tree", "changed-patch",
  ]))
  expect(proof.recovery.identityRefusals).toEqual(expect.arrayContaining([
    "revoked-owner", "changed-turn", "changed-approval", "unauthorized-token",
  ]))

  // #464/#459 fencing: original operation settled once; unknown hold/effect retained; stale fence refused.
  expect(proof.fencing).toMatchObject({
    ownerGeneration: 1, successorGeneration: 2, staleFenceRejected: true,
    unknownHoldRetained: true, unknownEffectRetained: true,
    operationSettled: true, operationRetirement: true,
    unknown: { state: "unknown", reason: "provider response unavailable" },
  })
  expect(proof.ownership).toMatchObject({
    staleHandleRejected: true, stalePublishRejected: true, seam: "standalone-ledger-fence",
    lifecycleAdapter: "standalone-workspace-lifecycle",
    stalePublishBoundary: {
      ledgerClaimRefusals: 1, workspaceFetches: 0, stowPutAttempts: 0,
      directStowEffectCalls: 0, directStowPutAttempts: 0,
    },
  })
  expect(proof.controller).toEqual({ mapIntegrity: "hmac-sha256-v1", keyed: true, sequence: 1 })
  expect(proof.ownership.before).toBeGreaterThanOrEqual(1)
  expect(proof.ownership.after).toBe(proof.ownership.before + 1)

  // #485/#464: exact conflict/discard, terminal disposal and clean restore of the joined selection.
  expect(proof.conflict).toMatchObject({
    status: "discarded", headRevision: proof.headAfterAdvance, headAfterDiscard: proof.headAfterAdvance,
    candidateMode: 0o755, writesDuringInspect: 0, discardedReplayWrites: 0,
  })
  expect(proof.disposal).toMatchObject({
    before: "draining", after: "released", disconnects: 1,
    pendingReceipt: "committed", lateWriteRefused: true,
  })
  expect(proof.review).toMatchObject({
    candidateMatchesHead: false, restoredMatchesHead: true,
    restoredTree: proof.review.selectedTree,
  })
  expect(proof.restore).toMatchObject({ head: proof.selection.revisionID, excludedRejected: 3 })
  expect(proof.restore.objects).toBeGreaterThan(0)
  expect(proof.writes).toMatchObject({ conflict: 2, discard: 0, recovery: 0 })
  expect(proof.writes.pending).toBeGreaterThan(0)
}, 90_000)
