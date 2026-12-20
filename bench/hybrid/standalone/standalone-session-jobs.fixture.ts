import { appendFileSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { openStandaloneConversationStorage, provisionStandaloneConversationStorage } from "../../../scripts/standalone-conversation-storage"
import { openStandaloneSessionAdmission, type StandaloneSessionAdmissionOptions } from "../../../scripts/standalone-session-admission"
import { standaloneSessionJobs } from "../../../scripts/standalone-session-jobs"
import { verifySessionOwner } from "../../../src/conversation/session-owner"
import { handleSettingsAccountingRequest } from "../../../src/settings-usage-ledger"
import { ConversationStore } from "../../../src/state"
import { newTurn, turnDigest } from "../../../src/turns"

const conversationID = "restart-fixture"
const request = { text: "synthetic prompt", idempotencyKey: "restart-key" }

async function commitQueue(directory: string) {
  await provisionStandaloneConversationStorage(directory)
  const handle = await openStandaloneConversationStorage(directory, conversationID)
  await verifySessionOwner(handle, true)
  await handle.transaction(async tx => {
    const store = new ConversationStore(tx)
    const queueID = "queued-operation"
    const turn = newTurn({ delivery: "queue", digest: await turnDigest({ text: request.text, delivery: "queue" }), state: "queued", queueID })
    await store.beginTurn(turn, { key: request.idempotencyKey })
    await store.enqueue({
      id: queueID, turnID: turn.id, ...request, source: "http",
      attempts: 0, enqueuedAt: turn.acceptedAt, nextAttemptAt: turn.acceptedAt,
    })
    await standaloneSessionJobs(tx).schedule("admission:retry", turn.acceptedAt, { queueID })
  })
  process.kill(process.pid, "SIGKILL")
}

function fixtureOptions(directory: string): StandaloneSessionAdmissionOptions {
  const pending = async () => false
  return {
    conversationID, stateDirectory: directory, workspaceDirectory: directory,
    openCode: {
      async createSession() {
        if (mode === "offline") {
          appendFileSync(join(directory, "starts"), "start\n")
          throw new Error("offline runtime unavailable")
        }
        return { id: "ses_fixture" }
      },
      async getSession(id) { return { id } },
      async context(sessionID) {
        if (mode !== "receipt") return []
        const id = readFileSync(join(directory, "accepted"), "utf8").trim()
        return [{ type: "user", sessionID, id }]
      },
      async prompt(_sessionID, _text, { id }) {
        // The mock accepts outside SQLite before returning its receipt.
        appendFileSync(join(directory, "accepted"), id + "\n")
        if (mode === "accept") process.kill(process.pid, "SIGKILL")
        return { accepted: true }
      },
    },
    settings: {
      async fetch(input, init) {
        if (input !== "https://settings/usage/reserve" || typeof init?.body !== "string") {
          throw new Error("unexpected accounting request")
        }
        const { reservationID } = JSON.parse(init.body)
        if (reserving) {
          appendFileSync(join(directory, "reserved"), reservationID + "\n")
          return accounting(directory, new Request(input, init))
        }
        return Response.json({ ok: true, reservationID, date: "2026-12-16" })
      },
    },
    ...(mode === "no-observer" ? {} : {
      observation: {
        client() { throw new Error("fixture receipt unavailable") },
        verifyWorkspace: pending,
      },
    }),
    async beforeDispatch() { if (reserving) process.kill(process.pid, "SIGKILL") },
    recovery: {
      active: () => false, pumping: () => false, pendingUpgrade: pending, pendingMaintenance: async () => mode === "maintenance",
      providerRepairPending: pending, workspacePending: pending, upgradePending: pending,
    },
    delivery: {
      async event() {}, async count() {},
      waitUntil(promise) { void promise.catch(() => {}) },
    },
  }
}

async function accounting(directory: string, request: Request) {
  const handle = await openStandaloneConversationStorage(directory, "fixture-settings")
  try {
    const result = await handleSettingsAccountingRequest(request, {
      transaction: run => handle.transaction(tx => run({ ...tx, async delete(key) { await tx.delete(key) } })),
    }, {})
    if (!result) throw new Error("unexpected accounting request")
    return result
  } finally {
    await handle.close()
  }
}

async function replaceOwner(directory: string) {
  const handle = await openStandaloneConversationStorage(directory, conversationID)
  try {
    return await handle.transaction(async tx => {
      const jobs = standaloneSessionJobs(tx)
      const store = new ConversationStore(tx)
      const id = (await store.recoveryState()).turns?.[0].id
      if (!id) throw new Error("missing turn")
      if (mode === "reserved-cancel") {
        await store.transitionTurn(id, { cancellation: { requested: true, observedStop: false, settled: false } })
      }
      if (mode === "reserved-generation") await store.transitionTurn(id, { runtimeGeneration: "new" })
      if (mode === "reserved-epoch") await tx.put("conversationJobEpoch", 42)
      const due = await jobs.next()
      if (due && ["reserved-replace", "reserved-late"].includes(mode)) {
        await jobs.schedule(due.kind, now + 60_000, due.payload)
      }
      return (await jobs.next())?.token
    })
  } finally {
    await handle.close()
  }
}

async function reservedRestart(directory: string) {
  const options = fixtureOptions(directory)
  const release = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  let lookups = 0
  let replacement: string | undefined
  options.settings.fetch = async (input, init) => {
    const lookup = new Request(String(input), init)
    appendFileSync(join(directory, "requests"), lookup.method + "\n")
    const url = new URL(lookup.url)
    const id = readFileSync(join(directory, "reserved"), "utf8").trim()
    if (lookup.method !== "GET" || url.pathname !== "/usage/cutover" || url.searchParams.get("conversationID") !== conversationID ||
      url.searchParams.get("reservationID") !== id) throw new Error("expected original reservation lookup")
    lookups++
    if (mode === "reserved-retired") {
      const released = await accounting(directory, new Request("https://settings/usage/release", {
        method: "POST", body: JSON.stringify({ conversationID, reservationID: id, date: "2026-12-16" }),
      }))
      if (!released.ok) throw new Error("fixture could not retire hold")
    }
    const result = await accounting(directory, lookup)
    started.resolve()
    await release.promise
    if (mode === "reserved-unknown") return new Response(null, { status: 503 })
    return result
  }
  const prompt = options.openCode.prompt
  options.openCode.prompt = async (...args) => {
    await prompt(...args)
    if (mode === "reserved-late") replacement = await replaceOwner(directory)
    if (mode === "reserved-lost") throw new Error("reply lost")
    return { accepted: true }
  }
  const [host, peer] = await Promise.all([openStandaloneSessionAdmission(options), openStandaloneSessionAdmission(options)])
  await Promise.race([started.promise, host.startup])
  const [receipt, duplicate] = await Promise.all([peer.message(request).then(response => response.json()), host.wakeOnce()])
  if (lookups && mode !== "reserved-late") replacement = await replaceOwner(directory)
  release.resolve()
  const progressed = await host.startup
  const status = await host.status()
  await host.close()
  console.log(JSON.stringify({ shared: host === peer, receipt, duplicate, progressed, status, lookups, replacement }))
}

async function activationRace(directory: string) {
  const options = fixtureOptions(directory)
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let deliveries = 0
  options.delivery.event = async () => { deliveries++ }
  options.delivery.count = async () => { deliveries++ }
  const prompt = options.openCode.prompt
  options.openCode.prompt = async (...args) => {
    await prompt(...args)
    started.resolve()
    await release.promise
    return { accepted: true }
  }
  const [first, second] = await Promise.all([
    openStandaloneSessionAdmission(options),
    openStandaloneSessionAdmission({ ...options, stateDirectory: directory + "/." }),
  ])
  const requests = Promise.all([first.message(request), second.message(request)])
  await started.promise
  const receipts = await Promise.all((await requests).map(response => response.json()))
  const otherOptions = fixtureOptions(directory)
  otherOptions.conversationID = "another-key"
  let otherPrompts = 0
  otherOptions.openCode.prompt = async () => { otherPrompts++; return { accepted: true } }
  const other = await openStandaloneSessionAdmission(otherOptions)
  const otherStatus = (await other.message(request)).status
  await other.close()

  // Close while the accepted prompt is still waiting for its reply. Reopen
  // over the ambiguous hold and replace the wake before returning that reply.
  const closing = first.close()
  const [reopened, peer] = await Promise.all([
    openStandaloneSessionAdmission(options), openStandaloneSessionAdmission(options),
  ])
  await closing
  await reopened.startup
  const inspector = await openStandaloneConversationStorage(directory, conversationID)
  const jobs = standaloneSessionJobs({ ...inspector.storage, transaction: inspector.transaction })
  const observation = await jobs.next()
  if (!observation) throw new Error("missing observation on restart")
  await jobs.observe(now + 1_000, observation.payload)
  const replacement = await jobs.next()
  const beforeRelease = deliveries
  release.resolve()
  const staleProgress = await first.startup
  await first.close()
  const status = await reopened.status()
  const staleAck = await jobs.acknowledge(observation.kind, observation.token)
  const staleRequest = (await first.message(request)).status
  await inspector.close()
  await reopened.close()
  console.log(JSON.stringify({
    shared: first === second, fresh: first !== reopened, receipts, otherStatus, otherPrompts,
    staleProgress, staleRequest, status, staleAck, sharedReplacement: reopened === peer,
    replaced: observation.token !== replacement?.token, replacement, lateDeliveries: deliveries - beforeRelease,
  }))
}

async function interruptedPreparation(directory: string) {
  const options = fixtureOptions(directory)
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const pause = () => {
    started.resolve()
    return release.promise
  }
  if (mode === "prepare-create") {
    options.openCode.createSession = async () => { await pause(); return { id: "retired-session" } }
  } else {
    options.openCode.context = async () => { await pause(); return [] }
  }
  const first = await openStandaloneSessionAdmission(options)
  await started.promise
  const before = await first.status()
  await first.close()
  const reopened = await openStandaloneSessionAdmission(fixtureOptions(directory))
  const progressed = await reopened.startup
  release.resolve()
  const staleProgress = await first.startup
  const after = await reopened.status()
  await reopened.close()
  console.log(JSON.stringify({ before, progressed, staleProgress, after }))
}

async function activationCleanup(directory: string) {
  const options = fixtureOptions(directory)
  const missing = await openStandaloneSessionAdmission(options).then(() => false, () => true)
  await provisionStandaloneConversationStorage(directory)
  const inspector = await openStandaloneConversationStorage(directory, conversationID)
  const key = "sessionJob:turn:observe"
  await inspector.storage.put(key, { version: 0 })
  const broken = await openStandaloneSessionAdmission(options)
  const failed = await broken.startup.then(() => false, () => true)
  const failedLive = broken.isLive()
  await inspector.storage.delete(key)
  const fresh = await openStandaloneSessionAdmission(options)
  await fresh.startup
  await broken.close()
  const conflict = await openStandaloneSessionAdmission({ ...options, workspaceDirectory: join(directory, "other") })
    .then(() => false, () => true)
  const shared = await openStandaloneSessionAdmission(options) === fresh
  const retired = (await broken.message(request)).status
  const idle = (await fresh.status()).phase
  await fresh.suspendWakes()
  const suspendedLive = fresh.isLive()
  const closing = fresh.close()
  const closingLive = fresh.isLive()
  await closing
  await inspector.close()
  console.log(JSON.stringify({ missing, failed, conflict, shared, retired, idle, failedLive, suspendedLive, closingLive }))
}

const [, , mode, directory, clock] = process.argv
const reserving = mode === "reserve" || mode === "reserve-immediate"
const now = Number(clock)
Date.now = () => now

if (mode === "commit") await commitQueue(directory)
else if (mode === "reserve-immediate") {
  await provisionStandaloneConversationStorage(directory)
  const host = await openStandaloneSessionAdmission(fixtureOptions(directory))
  await host.message(request)
} else if (mode.startsWith("reserved-")) await reservedRestart(directory)
else if (mode === "cleanup") await activationCleanup(directory)
else if (mode.startsWith("prepare-")) await interruptedPreparation(directory)
else if (mode === "activation") await activationRace(directory)
else {
  const host = await openStandaloneSessionAdmission(fixtureOptions(directory))
  try {
    // Opening the host alone must discover the wake. No manual tick or request.
    const progressed = await host.startup
    console.log(JSON.stringify({ progressed, dispatch: (await host.status()).dispatch }))
  } finally {
    await host.close()
  }
}
