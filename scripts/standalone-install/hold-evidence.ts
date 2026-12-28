import { strict as assert } from "node:assert"
import { isDeepStrictEqual } from "node:util"
import { sameConversationJobOwner } from "../../src/conversation/job-descriptors"
import { isEmbeddedSessionOwnerMetadata, SESSION_OWNER_KEY } from "../../src/conversation/session-owner"
import type { ConversationState } from "../../src/conversation-state"
import { ConversationStore } from "../../src/state"
import { agentSettingsName } from "../../src/vault"
import { qualificationLedger } from "../../test/helpers/qualification-ledger"
import { openStandaloneHostStorage } from "../standalone-host-storage"
import { standaloneSessionJobs, type StandaloneSessionWake } from "../standalone-session-jobs"
import { scanStandaloneWakeIndex } from "../standalone-session-wake-index"
import { fixtureAgent, fixtureConversationKey } from "./fixture"

function activeTurn(state: ConversationState, turnID: string, phase: "running" | "settling") {
  const hold = state.budgetReservation
  const sessionID = state.sessionID
  assert.ok(hold?.dispatched && hold.date && hold.reservationID && sessionID, "Missing dispatched reservation")
  assert.ok(state.phase === phase && !state.admissionID && !state.queue?.length && state.turnID === turnID,
    "Ambiguous fixture state")
  const owner = { conversationID: fixtureConversationKey(), reservationID: hold.reservationID, date: hold.date }
  return { turnID, sessionID, owner, hold }
}

export type Evidence = ReturnType<typeof activeTurn>

function checkOwner(state: ConversationState, evidence: Evidence) {
  const turn = state.turns?.[0]
  assert.ok(state.turns?.length === 1 && turn?.id === evidence.turnID && turn.sessionID === evidence.sessionID &&
    turn.reservationID === evidence.owner.reservationID && turn.state === "running", "Unverified fixture turn")
}

function checkWakes(pending: StandaloneSessionWake[], { sessionID, owner }: Evidence) {
  const wake = pending.find(job => job.kind === "turn:observe")
  assert.ok(wake && sameConversationJobOwner(wake.payload, {
    sessionID, reservationID: owner.reservationID, reservationDate: owner.date,
  }), "Unverified observation owner")
  // The admission fallback may still be awaiting its first sweep.
  for (const job of pending) {
    if (job === wake) continue
    assert.ok(job.kind === "recovery:wake" && job.payload.reason === "inflight-admission-recovery" &&
      job.payload.admissionID && sameConversationJobOwner(job.payload, { admissionID: job.payload.admissionID }),
      "Unexpected pending work")
  }
}

// Rehearsal assertions only. Read between processes, before allowing the next
// launch. A poll may renew its token and deadline, never its logical owner.
export async function heldTurn(directory: string, turnID: string, phase: "held" | "reported" = "held") {
  const conversationID = fixtureConversationKey()
  const host = await openStandaloneHostStorage(directory)
  try {
    const conversation = host.conversation(conversationID)
    const { marker, state, pending } = await conversation.transaction(async tx => ({
      marker: await tx.get(SESSION_OWNER_KEY),
      state: await new ConversationStore(tx).get(),
      pending: await standaloneSessionJobs(tx).pending(),
    }))
    assert.ok(isEmbeddedSessionOwnerMetadata(SESSION_OWNER_KEY, marker), "Missing embedded session owner")
    const evidence = activeTurn(state, turnID, phase === "reported" ? "settling" : "running")
    checkOwner(state, evidence)
    const { owner, sessionID } = evidence
    const rows = await host.conversation(agentSettingsName(fixtureAgent)).transaction(tx => tx.list({ limit: 1000 }))
    qualificationLedger(rows, owner, phase, sessionID)
    const prompt = await conversation.storage.get("fixture:prompt")
    assert.ok(isDeepStrictEqual(prompt, { count: 1, sessionID, id: `msg_${owner.reservationID}` }),
      "Missing or repeated synthetic prompt")
    checkWakes(pending, evidence)
    const index = await scanStandaloneWakeIndex({ stateDirectory: directory, authorizedConversationKeys: [conversationID] })
    assert.ok(!index.removed && index.entries.length === pending.length && pending.every(job =>
      index.entries.some(entry => entry.kind === job.kind && entry.token === job.token && entry.time === job.time)),
      "Observation index mismatch")
    return evidence
  } finally { await host.close() }
}

export async function verifyHeldTurn(directory: string, expected: Evidence, phase: "held" | "reported" = "held") {
  assert.ok(isDeepStrictEqual(await heldTurn(directory, expected.turnID, phase), expected), "Changed unresolved turn")
}
