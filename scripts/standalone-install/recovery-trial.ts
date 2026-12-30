import { strict as assert } from "node:assert"
import { isDeepStrictEqual } from "node:util"
import { ConversationStore } from "../../src/state"
import { agentSettingsName } from "../../src/vault"
import { qualificationLedger } from "../../test/helpers/qualification-ledger"
import { openStandaloneHostStorage, type StandaloneHostStorage } from "../standalone-host-storage"
import { standaloneSessionJobs, type StandaloneSessionWake } from "../standalone-session-jobs"
import { prepareObservation } from "../standalone-session-recovery"
import { fixtureAgent, fixtureConversationKey } from "./fixture"
import { verifyHeldTurn, type Evidence } from "./hold-evidence"
import type { ObservationMode, ObservationReceipt } from "./observation-fixture"

const key = fixtureConversationKey()
type Start = (mode: ObservationMode) => Promise<void>

async function stopped<T>(directory: string, run: (host: StandaloneHostStorage) => Promise<T>) {
  const host = await openStandaloneHostStorage(directory)
  try { return await run(host) } finally { await host.close() }
}

// Advance the synthetic deadline while stopped. Keep the real owner and let
// the normal startup sweep handle the admission fallback independently.
async function makeDue(directory: string) {
  return stopped(directory, host => host.conversation(key).transaction(async tx => {
    const jobs = standaloneSessionJobs(tx)
    const pending = await jobs.pending()
    for (const job of pending) await jobs.schedule(job.kind, 0, job.payload)
    const due = (await jobs.pending()).find(job => job.kind === "turn:observe")
    assert.ok(due && due.time === 0, "Missing due observation")
    return due
  }))
}

async function delivery(host: StandaloneHostStorage, due: StandaloneSessionWake, count: number) {
  const conversation = host.conversation(key)
  const receipt = await conversation.storage.get<ObservationReceipt>("fixture:observation")
  assert.ok(receipt?.token === due.token && receipt.count === count, "Unexpected observation delivery")
  return conversation
}

export async function pendingTrial(directory: string, original: Evidence, start: Start) {
  await verifyHeldTurn(directory, original)
  const due = await makeDue(directory)
  await verifyHeldTurn(directory, original)
  await start("pending")
  await stopped(directory, async host => {
    const conversation = await delivery(host, due, 1)
    const storage = { ...conversation.storage, transaction: conversation.transaction }
    const jobs = standaloneSessionJobs(storage)
    const renewed = await jobs.pending()
    assert.ok(renewed.length === 1 && renewed[0]?.kind === "turn:observe" &&
      renewed[0].token !== due.token && renewed[0].time > due.time, "Expected only the renewed poll")
    let reads = 0
    const read = async () => { reads++; return [] }
    for (const token of [due.token, crypto.randomUUID()]) {
      assert.equal(await prepareObservation(storage, { ...due, token }, read, new AbortController().signal), "stale")
      assert.equal(await jobs.acknowledge(due.kind, token), false)
    }
    assert.equal(reads, 0)
    assert.ok(isDeepStrictEqual(await jobs.pending(), renewed), "Stale delivery changed the renewal")
  })
  await verifyHeldTurn(directory, original)
}

export async function terminalTrial(directory: string, original: Evidence, start: Start) {
  await verifyHeldTurn(directory, original)
  const first = await makeDue(directory)
  await verifyHeldTurn(directory, original)
  await start("lose-ack")
  const reported = await stopped(directory, async host => {
    const conversation = await delivery(host, first, 1)
    const reports = await conversation.storage.get<string[]>("fixture:reports")
    assert.ok(reports?.length === 1 && reports[0], "Expected a committed usage report")
    return reports[0]
  })
  await verifyHeldTurn(directory, original, "reported")
  const retry = await makeDue(directory)
  await verifyHeldTurn(directory, original, "reported")
  await start("terminal")
  await stopped(directory, async host => {
    const conversation = await delivery(host, retry, 2)
    const reports = await conversation.storage.get<string[]>("fixture:reports")
    assert.ok(isDeepStrictEqual(reports, [reported, reported]), "Receipt changed on replay")
    // A replay may refresh updatedAt. Compare every business field and row count in both phases.
    const rows = await host.conversation(agentSettingsName(fixtureAgent)).transaction(tx => tx.list({ limit: 1000 }))
    qualificationLedger(rows, original.owner, "settled", original.sessionID)
    const state = await new ConversationStore(conversation.storage).get()
    const turn = state.turns?.[0]
    assert.ok(turn?.id === original.turnID && turn.state === "completed" && !state.budgetReservation, "Unsettled turn")
    const prompt = await conversation.storage.get("fixture:prompt")
    assert.ok(isDeepStrictEqual(prompt, { count: 1, sessionID: original.sessionID, id: "msg_" + original.owner.reservationID }),
      "Terminal replay resent a prompt")
  })
}
