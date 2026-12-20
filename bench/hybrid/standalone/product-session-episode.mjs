import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { assertAccountingPolicy } from "../../../src/accounting-policy.ts"
import { ConversationStore } from "../../../src/state.ts"
import { handleSettingsAccountingRequest } from "../../../src/settings-usage-ledger.ts"
import { openStandaloneSessionAdmission } from "../../../scripts/standalone-session-admission.ts"
import { standaloneSessionRoutes } from "../../../scripts/standalone-session-routes.ts"
import { standaloneEditDecision } from "../../../scripts/standalone-edit-decision.ts"
import { openStandaloneWorkspaceLedger } from "../../../scripts/standalone-workspace-ledger.ts"
import { openStandaloneConversationStorage, provisionStandaloneConversationStorage } from "../../../scripts/standalone-conversation-storage.ts"
import { standaloneSessionJobs } from "../../../scripts/standalone-session-jobs.ts"
import { verifySessionOwner } from "../../../src/conversation/session-owner.ts"

const conversationID = "portable-opencode-conversation"
const text = "Use CodeMode to read README.md at the current revision, append the verification line, then read it back."
const body = { text, idempotencyKey: "standalone-read-edit-restart" }

/** Exercise the ordinary authenticated message path, using the pinned local model and server. */
export async function productSessionEpisode(root, workspaceDirectory, client, native = undefined, joined = undefined, binding = native?.binding) {
  const stateDirectory = join(root, "conversation")
  const settingsDirectory = join(root, "settings")
  for (const directory of [stateDirectory, settingsDirectory]) {
    await mkdir(directory, { mode: 0o700 })
    await provisionStandaloneConversationStorage(directory)
  }
  let settings = await openStandaloneConversationStorage(settingsDirectory, "global")
  let readState = await openStandaloneConversationStorage(stateDirectory, conversationID)
  let store = new ConversationStore(readState.storage)
  // Provision the normal embedded owner and repository binding through the
  // same selection/receipt methods used by the product path.
  if (binding) {
    await verifySessionOwner(readState, true)
    const selection = { repository: binding.repository, baseBranch: binding.baseBranch, workingBranch: binding.workingBranch }
    const selected = await store.selectWorkspaceRepository(selection, binding.bindingID)
    assert.ok(selected.kind === "selected" || selected.kind === "existing")
    assert.equal(await store.acknowledgeWorkspaceRepository(binding), true)
  }
  const admissionBody = native?.grant ? { ...body, nativeCheckGrant: native.grant } : body
  const apiToken = randomBytes(32).toString("base64url")
  const toolPeer = randomBytes(32).toString("base64url")
  const toolCalls = []
  const promptIDs = []
  const settingsRequests = []
  let nativeRequestID
  let lostAck = false
  let verifyWorkspace
  const settingsPort = { async fetch(input, init) {
    const request = new Request(input, init)
    const response = await handleSettingsAccountingRequest(request, settings, {})
    settingsRequests.push({ method: request.method, path: new URL(request.url).pathname,
      status: response?.status ?? 404, ok: response?.ok ?? false })
    if (!joined && !lostAck && new URL(request.url).pathname === "/usage" && response?.ok) {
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
      await joined?.beforePrompt?.({ sessionID, promptID: options.id })
      return client().session.prompt({ sessionID, text: prompt, ...options })
    },
  }
  async function accountingRows() {
    return settings.transaction(async tx => ({
      holds: [...(await tx.list({ prefix: "reservation:" })).entries()],
      usage: [...(await tx.list({ prefix: "usage:" })).entries()],
      retirements: [...(await tx.list({ prefix: "reservation-retired:" })).entries()],
    }))
  }
  async function accounting() {
    return { ...await accountingRows(), settingsRequests: [...settingsRequests], promptIDs: [...promptIDs] }
  }
  const openHost = () => openStandaloneSessionAdmission({
    stateDirectory, workspaceDirectory, conversationID, openCode, settings: settingsPort,
    observation: { client, verifyWorkspace: state => verifyWorkspace ? verifyWorkspace(state) : false },
    beforeDispatch: async () => {
      assertAccountingPolicy(await client().config.get({ location: { directory: workspaceDirectory } }))
      if (!joined) return
      // The verifier writes the controller admission from the live Settings hold here.
      await joined.beforeDispatch({ conversationID, sessionID: (await store.get()).sessionID, accounting: await accounting() })
    },
    recovery: { active: () => false, pumping: () => false, pendingUpgrade: async () => false,
      providerRepairPending: async () => false, workspacePending: async () => false, upgradePending: async () => false },
    delivery: { event: event => store.appendEvent(event), count: async () => {}, waitUntil: promise => { void promise } },
    ...(native ? { nativeWriter: {
      ...native.admission,
      async afterWait(requestID, result) {
        native.interrupted = { requestID, result, state: await store.get() }
        native.onWait?.(native.interrupted)
        await native.admission.afterWait?.(requestID, result)
      },
    } } : {}),
  })
  let host = await openHost()
  // The verifier choreographs the interruption, so only the reopening host
  // after the pause runs automatic wakes.
  await host.suspendWakes()
  // The OpenCode process owns the edit ledger. Do not contend for it at startup.
  let retiring = false
  const route = standaloneSessionRoutes({
    conversationID, apiToken, toolPeer, message: input => host.message(input),
    async startNativeWriter(input) {
      try {
        const result = await host.startNativeWriter(input)
        nativeRequestID = result?.requestID
        return result
      } catch (error) {
        native?.onNativeStartError?.(error)
        throw error
      }
    },
    waitNativeWriter: input => host.waitNativeWriter(input),
    editDecision(input) {
      const active = host
      return standaloneEditDecision({
        conversation: readState, activeToolOwner: call => active.activeToolOwner(call),
        receipts: { async transaction(read) {
          const ledger = await openStandaloneWorkspaceLedger(join(root, "workspace-ledger"))
          try { return await ledger.transaction(read) } finally { await ledger.close() }
        } },
        current: () => !retiring && active === host && active.isLive(),
      }, input)
    },
    async activeToolOwner(call) {
      const owner = await host.activeToolOwner(call)
      if (owner) toolCalls.push({ ...call, operationID: owner.operationID })
      return owner
    },
  })
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: route })
  const messageURL = new URL("/api/conversations/" + conversationID + "/messages", server.url)
  const post = () => fetch(messageURL, { method: "POST", headers: { authorization: "Bearer " + apiToken,
    "content-type": "application/json" }, body: JSON.stringify(admissionBody), redirect: "error" })
  const reopen = async (startWakes = false) => {
    retiring = true
    await Promise.all([host.close(), readState.close(), settings.close()])
    readState = await openStandaloneConversationStorage(stateDirectory, conversationID)
    store = new ConversationStore(readState.storage)
    settings = await openStandaloneConversationStorage(settingsDirectory, "global")
    host = await openHost()
    retiring = false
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
      return { conversationID, sessionID: first.sessionID, operationID: state.budgetReservation.reservationID }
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
    async reopenNativeCollector() { await reopen(true) },
    releaseWaitRoute() { native?.releaseWaitRoute?.() },
    async nativeRequestID() { return nativeRequestID },
    proofReady: native?.proofReady,
    recoveredProof: native?.recoveredProof,
    waitReturned: native?.waitReturned,
    runnerStarted: native?.runnerStarted,
    recoveryRunnerStarted: native?.recoveryRunnerStarted,
    executeCollectorFinished: native?.executeCollectorFinished,
    recoveryCollectorFinished: native?.recoveryCollectorFinished,
    runnerStarts: native?.runnerStarts,
    async state() { return store.get() },
    async turnOutput(turnID) { return store.readTurnOutput(turnID) },
    async nativeJobRows(requestID) {
      return {
        host: await readState.storage.get("nativeWriterHost:v1:" + requestID),
        coordinator: await readState.storage.get("nativeWriterJob:v1:" + requestID),
      }
    },
    async budgetLedger() {
      return settings.transaction(async tx => ({
        holds: await tx.list({ prefix: "reservation:" }),
        retirements: await tx.list({ prefix: "reservation-retired:" }),
      }))
    },
    async accountingRows() { return accountingRows() },
    async accounting() { return accounting() },
    collectorRoot: native?.collectorRoot,
    interrupted: native?.interrupted,
    async settle(check) {
      // Quiesce the timer so the interrupted settlement is the only pump;
      // the next host must recover it automatically.
      await host.suspendWakes()
      verifyWorkspace = check
      const id = first.turn.id
      let settled = await store.get()
      let original
      if (native && settled.phase === "idle" && !settled.budgetReservation) {
        // Native result recovery held the terminal observer until Stow proof
        // was accepted. Its durable wake may then retry the lost usage ack
        // before this verifier regains control.
        assert.ok(lostAck, "the fixture exercised a lost usage acknowledgement")
        original = await settings.transaction(tx => tx.list({ prefix: "usage-source:" }))
      } else {
        await host.observe()
        settled = await store.get()
        if (native && settled.phase === "idle" && !settled.budgetReservation) {
          assert.ok(lostAck, "the fixture exercised a lost usage acknowledgement")
          original = await settings.transaction(tx => tx.list({ prefix: "usage-source:" }))
        } else {
          assert.ok(lostAck && settled.budgetReservation?.dispatched && settled.settlementError, "ambiguous usage acknowledgement retained its owner")
          original = await settings.transaction(tx => tx.list({ prefix: "usage-source:" }))
          assert.equal(original.size, 1)
          await reopen(true)
          // No explicit observe: reopening the host must process the durable wake
          // left by the interrupted settlement on its own.
          settled = await waitForAutomaticSettlement()
        }
      }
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
      const nativeExecution = native ? await (async () => {
        const context = await client().session.context({ sessionID: first.sessionID })
        const assistant = [...context].reverse().find(message => message.type === "assistant")
        const finalText = assistant?.content?.filter(part => part.type === "text").map(part => part.text).join("")
        const output = JSON.parse(finalText)
        const requestID = output.native.requestID
        return readState.transaction(async tx => {
        const rows = await tx.list({ prefix: "nativeExecutionUsage:v1:", limit: 3 })
        assert.equal(rows.size, 2, "one turn sample and one request binding are retained")
        const turnRow = rows.get(`nativeExecutionUsage:v1:turn:${encodeURIComponent(id)}`)
        const requestRow = rows.get(`nativeExecutionUsage:v1:request:${encodeURIComponent(requestID)}`)
        assert.equal(turnRow?.requestID, requestID)
        assert.equal(turnRow?.sample?.state, "measured")
        assert.equal(requestRow?.turnID, id)
        assert.equal(requestRow?.requestID, requestID)
        return { requestID, state: turnRow.sample.state, durableRows: rows.size,
          activeMs: turnRow.sample.stoppedAt - turnRow.sample.startedAt }
        })
      })() : undefined
      return { turnID: id, lostUsageAcknowledgement: lostAck, automaticWakeProcessing: true,
        sourceRows: sources.size, retirements: retirements.size,
        input: total.input, output: total.output, phase: settled.phase, replayState: replay.turn.state,
        ...(nativeExecution ? { nativeExecution } : {}) }
    },
    async close() {
      retiring = true
      await server.stop(true)
      await Promise.all([host.close(), readState.close(), settings.close()])
    },
  }
}
