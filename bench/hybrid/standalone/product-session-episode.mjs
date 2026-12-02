import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { assertAccountingPolicy } from "../../../src/accounting-policy.ts"
import { ConversationStore } from "../../../src/state.ts"
import { handleSettingsAccountingRequest } from "../../../src/settings-usage-ledger.ts"
import { openStandaloneSessionAdmission } from "../../../scripts/standalone-session-admission.ts"
import { standaloneSessionRoutes } from "../../../scripts/standalone-session-routes.ts"
import { openStandaloneConversationStorage, provisionStandaloneConversationStorage } from "../../../scripts/standalone-conversation-storage.ts"
import { standaloneSessionJobs } from "../../../scripts/standalone-session-jobs.ts"

const conversationID = "portable-opencode-conversation"
const text = "Use CodeMode to read README.md at the current revision, append the verification line, then read it back."
const body = { text, idempotencyKey: "standalone-read-edit-restart" }

/** Exercise the ordinary authenticated message path, using the pinned local model and server. */
export async function productSessionEpisode(root, workspaceDirectory, client) {
  const stateDirectory = join(root, "conversation")
  const settingsDirectory = join(root, "settings")
  for (const directory of [stateDirectory, settingsDirectory]) {
    await mkdir(directory, { mode: 0o700 })
    await provisionStandaloneConversationStorage(directory)
  }
  let settings = await openStandaloneConversationStorage(settingsDirectory, "global")
  let readState = await openStandaloneConversationStorage(stateDirectory, conversationID)
  let store = new ConversationStore(readState.storage)
  const apiToken = randomBytes(32).toString("base64url")
  const toolPeer = randomBytes(32).toString("base64url")
  const toolCalls = []
  const promptIDs = []
  let lostAck = false
  let verifyWorkspace
  const settingsPort = { async fetch(input, init) {
    const request = new Request(input, init)
    const response = await handleSettingsAccountingRequest(request, settings, {})
    if (!lostAck && new URL(request.url).pathname === "/usage" && response?.ok) {
      lostAck = true
      return new Response(null, { status: 503 })
    }
    return response ?? new Response(null, { status: 404 })
  } }
  const openCode = {
    createSession: ({ directory, title }) => client().session.create({ location: { directory }, title }),
    getSession: sessionID => client().session.get({ sessionID }),
    context: sessionID => client().session.context({ sessionID }),
    async prompt(sessionID, prompt, options) {
      promptIDs.push(options.id)
      return client().session.prompt({ sessionID, text: prompt, ...options })
    },
  }
  const openHost = () => openStandaloneSessionAdmission({
    stateDirectory, workspaceDirectory, conversationID, openCode, settings: settingsPort,
    observation: { client, verifyWorkspace: state => verifyWorkspace ? verifyWorkspace(state) : false },
    beforeDispatch: async () => assertAccountingPolicy(await client().config.get({ location: { directory: workspaceDirectory } })),
    recovery: { active: () => false, pumping: () => false, pendingUpgrade: async () => false,
      providerRepairPending: async () => false, workspacePending: async () => false, upgradePending: async () => false },
    delivery: { event: event => store.appendEvent(event), count: async () => {}, waitUntil: promise => { void promise } },
  })
  let host = await openHost()
  // The verifier choreographs the interruption, so only the reopening host
  // after the pause runs automatic wakes.
  await host.suspendWakes()
  const route = standaloneSessionRoutes({
    conversationID, apiToken, toolPeer, message: input => host.message(input),
    async activeToolOwner(call) {
      const owner = await host.activeToolOwner(call)
      if (owner) toolCalls.push({ ...call, operationID: owner.operationID })
      return owner
    },
  })
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: route })
  const messageURL = new URL("/api/conversations/" + conversationID + "/messages", server.url)
  const post = () => fetch(messageURL, { method: "POST", headers: { authorization: "Bearer " + apiToken,
    "content-type": "application/json" }, body: JSON.stringify(body), redirect: "error" })
  const reopen = async (startWakes = false) => {
    await Promise.all([host.close(), readState.close(), settings.close()])
    readState = await openStandaloneConversationStorage(stateDirectory, conversationID)
    store = new ConversationStore(readState.storage)
    settings = await openStandaloneConversationStorage(settingsDirectory, "global")
    host = await openHost()
    if (!startWakes) await host.suspendWakes()
  }
  async function waitForAutomaticSettlement(timeoutMs = 15_000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const state = await store.get()
      if (state.phase === "idle" && !state.budgetReservation) {
        // The host also consumes the superseded observation wake left by the
        // paused settlement before the turn reads as settled.
        if (!await standaloneSessionJobs(readState.storage).next()) return state
      }
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    throw new Error("automatic wake processing did not settle the turn")
  }
  let first
  return {
    ownerOrigin: server.url.origin, toolPeer, toolCalls,
    async submit() {
      const response = await post()
      first = await response.json()
      assert.equal(response.status, 200, `product message admitted (${first.error ?? "ok"})`)
      assert.equal(first.replayed, false)
      const state = await store.get()
      assert.ok(state.budgetReservation?.dispatched && state.turnID === first.turn?.id)
      return { sessionID: first.sessionID, operationID: state.budgetReservation.reservationID }
    },
    async reopenAndReplay() {
      await reopen()
      const response = await post()
      assert.equal(response.status, 200)
      const replay = await response.json()
      assert.equal(replay.turn?.id, first.turn.id)
      assert.equal(replay.replayed, true)
      const state = await store.get()
      assert.equal(state.turns.length, 1)
      assert.equal(state.sessionID, first.sessionID)
      assert.equal(state.turnID, first.turn.id)
      assert.deepEqual(promptIDs, ["msg_" + state.budgetReservation.reservationID])
      const hold = await settings.storage.get("reservation:" + conversationID)
      assert.equal(hold.reservationID, state.budgetReservation.reservationID)
      return { turnID: state.turnID, sessionID: state.sessionID, operationID: hold.reservationID,
        promptIDs, durableTurns: state.turns.length, replayed: replay.replayed }
    },
    async settle(check) {
      // Quiesce the timer so the interrupted settlement is the only pump;
      // the next host must recover it automatically.
      await host.suspendWakes()
      verifyWorkspace = check
      const id = first.turn.id
      await host.observe()
      const paused = await store.get()
      assert.ok(lostAck && paused.budgetReservation?.dispatched && paused.settlementError, "ambiguous usage acknowledgement retained its owner")
      const original = await settings.transaction(tx => tx.list({ prefix: "usage-source:" }))
      assert.equal(original.size, 1)
      await reopen(true)
      // No explicit observe: reopening the host must process the durable wake
      // left by the interrupted settlement on its own.
      const settled = await waitForAutomaticSettlement()
      assert.equal(settled.budgetReservation, undefined, "budget hold released after terminal usage was confirmed")
      assert.equal(settled.phase, "idle")
      assert.equal(settled.turns.find(turn => turn.id === id)?.state, "completed")
      const sources = await settings.transaction(tx => tx.list({ prefix: "usage-source:" }))
      const totals = await settings.transaction(tx => tx.list({ prefix: "usage:" }))
      const retirements = await settings.transaction(tx => tx.list({ prefix: "reservation-retired:" }))
      assert.equal(sources.size, 2, "one source per model step")
      assert.equal(totals.size, 1)
      assert.equal(retirements.size, 1)
      const total = [...totals.values()][0]
      assert.equal(total.input, 20)
      assert.equal(total.output, 2)
      assert.ok(sources.has([...original.keys()][0]), "replayed the originally committed source")
      const replay = await (await post()).json()
      assert.equal(replay.turn?.state, "completed")
      assert.equal(promptIDs.length, 1)
      return { turnID: id, lostUsageAcknowledgement: lostAck, automaticWakeProcessing: true,
        sourceRows: sources.size, retirements: retirements.size,
        input: total.input, output: total.output, phase: settled.phase, replayState: replay.turn.state }
    },
    async close() {
      await server.stop(true)
      await Promise.all([host.close(), readState.close(), settings.close()])
    },
  }
}
