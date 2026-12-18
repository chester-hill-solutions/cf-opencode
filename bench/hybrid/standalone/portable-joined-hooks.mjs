import assert from "node:assert/strict"
import {
  assertIsolatedAccountingDirectories, holdSnapshot, joinedAccountingEvidence, operationIdentity,
} from "./portable-joined-accounting.ts"

// The joined trace binds the locked controller admission to the live Settings
// hold. The verifier writes the controller's admission file before dispatch;
// the controller itself never reads Settings.
export function createJoinedHooks(writeAdmission) {
  const state = { failure: undefined, holdBefore: undefined, admission: undefined }
  return {
    state,
    async beforeDispatch({ conversationID, sessionID, accounting }) {
      try {
        assert.ok(sessionID, "the session identity precedes dispatch")
        const hold = holdSnapshot(accounting, conversationID)
        const identity = operationIdentity(hold)
        state.holdBefore = hold
        state.admission = { owner: "settings-reservation-hold", sessionID, operationID: identity.operationID }
        await writeAdmission(state.admission)
      } catch (error) {
        state.failure = error
        throw error
      }
    },
    beforePrompt({ sessionID, promptID }) {
      if (state.failure) return
      try {
        assert.ok(state.admission && state.holdBefore, "the Settings hold was written before prompt dispatch")
        assert.equal(state.admission.sessionID, sessionID, "the prompt belongs to the admitted session")
        assert.equal(promptID, operationIdentity(state.holdBefore).promptID, "the prompt id is msg_<reservationID>")
      } catch (error) { state.failure = error; throw error }
    },
  }
}

export function lockedProductReceipt(input) {
  const { binaryPath, binarySHA256, submitted, joined, evidence, lookupBefore, lookupAfter, state, head, baseRevision,
    journalDirectory, settingsDirectory, manifest, childEnvironment } = input
  const directories = assertIsolatedAccountingDirectories(settingsDirectory, journalDirectory)
  const holdAfter = holdSnapshot(lookupAfter, submitted.conversationID)
  const accounting = joinedAccountingEvidence({ conversationID: submitted.conversationID, operationID: submitted.operationID,
    holdBefore: joined.state.holdBefore, holdAfter, lookupBefore, lookupAfter, state })
  assert.equal(evidence.recoveryPUTs, 0, "the conflict lookup issued no recovery PUT")
  assert.ok(evidence.recoveryReads > 0, "the conflict lookup read the retained edit intent")
  assert.equal(evidence.staleDispatchRejected, true, "the successor refused the stale-generation dispatch")
  assert.equal(evidence.headUnchangedAfterRefusals, true, "refused dispatches left the Stow HEAD unchanged")
  assert.equal(evidence.generation, 1)
  assert.equal(evidence.successor, 2)
  assert.equal(evidence.controllerSignal, "SIGKILL")
  assert.equal(evidence.openCodeSignal, "SIGKILL")
  assert.equal(evidence.receipt?.status, "conflict", "the controller produced the retained conflict receipt")
  assert.equal(evidence.receipt?.parentRevision, baseRevision)
  assert.notEqual(head.revisionID, baseRevision, "the competing edit moved the Stow HEAD")
  assert.equal(head.revisionID, evidence.receipt?.headRevision)
  return {
    schemaVersion: 1,
    status: "passed",
    verifier: "joined Settings reservation hold, Linux locked turn and managed Stow",
    command: `bun bench/hybrid/standalone/portable-opencode-verify.mjs ${binaryPath} ${binarySHA256} --locked-turn-product`,
    platform: { os: process.platform, arch: process.arch, bun: Bun.version },
    stowBinarySHA256: binarySHA256,
    isolated: {
      home: "temporary private HOME/XDG root",
      provider: "fixture-only deterministic LanguageModelV3",
      providerFetchDisabled: true,
      childEnvironment,
      explicitFixtureCredentials: ["OPENCODE_PASSWORD", "PORTABLE_LOCKED_TOOLS"],
      storageCredentialsPassedToProvider: false,
      taskVMStarts: 0,
      accountingAuthority: "dated SQLite Settings hold; the PGlite workspace journal carries no accounting authority",
      ...directories,
    },
    conversation: { conversationID: submitted.conversationID, sessionID: submitted.sessionID,
      operationID: submitted.operationID, dispatchedPromptID: accounting.dispatchedPromptID, promptIDs: lookupAfter.promptIDs },
    accounting,
    workspace: { baseRevision, headAfterLookup: head.revisionID, conflict: evidence.receipt },
    conflictLookup: { sessionID: submitted.sessionID, prompt: "explicit same-session CodeMode recovery prompt",
      newPromptIssued: true, additionalRecoveryPUTs: evidence.recoveryPUTs },
    recovery: evidence,
    boundaries: {
      explicitRecoveryPrompt: "#464 evidence only; the conflict lookup issues a new same-session prompt and does not satisfy #695 no-new-prompt recovery",
      satisfies695NoNewPrompt: false,
    },
    sourceManifest: manifest,
  }
}
