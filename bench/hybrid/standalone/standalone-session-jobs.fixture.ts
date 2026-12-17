import { appendFileSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { openStandaloneConversationStorage, provisionStandaloneConversationStorage } from "../../../scripts/standalone-conversation-storage"
import { openStandaloneSessionAdmission } from "../../../scripts/standalone-session-admission"
import { standaloneSessionJobs } from "../../../scripts/standalone-session-jobs"
import { verifySessionOwner } from "../../../src/conversation/session-owner"
import { ConversationStore } from "../../../src/state"
import { newTurn } from "../../../src/turns"

const conversationID = "restart-fixture"

async function commitQueue(directory: string) {
  await provisionStandaloneConversationStorage(directory)
  const handle = await openStandaloneConversationStorage(directory, conversationID)
  await verifySessionOwner(handle, true)
  await handle.transaction(async tx => {
    const store = new ConversationStore(tx)
    const queueID = "queued-operation"
    const turn = newTurn({ delivery: "queue", digest: "synthetic", state: "queued", queueID })
    await store.beginTurn(turn)
    await store.enqueue({
      id: queueID, turnID: turn.id, text: "synthetic prompt", source: "http",
      attempts: 0, enqueuedAt: turn.acceptedAt, nextAttemptAt: turn.acceptedAt,
    })
    await standaloneSessionJobs(tx).schedule("admission:retry", turn.acceptedAt, { queueID })
  })
  process.kill(process.pid, "SIGKILL")
}

function openFixture(directory: string, interrupt = false) {
  const pending = async () => false
  return openStandaloneSessionAdmission({
    conversationID, stateDirectory: directory, workspaceDirectory: directory,
    openCode: {
      async createSession() { return { id: "ses_fixture" } },
      async getSession(id) { return { id } },
      async context(sessionID) {
        if (mode !== "receipt") return []
        const id = readFileSync(join(directory, "accepted"), "utf8").trim()
        return [{ type: "user", sessionID, id }]
      },
      async prompt(_sessionID, _text, { id }) {
        // The mock accepts outside SQLite before returning its receipt.
        appendFileSync(join(directory, "accepted"), id + "\n")
        if (interrupt) process.kill(process.pid, "SIGKILL")
        return { accepted: true }
      },
    },
    settings: {
      async fetch(input, init) {
        if (input !== "https://settings/usage/reserve" || typeof init?.body !== "string") {
          throw new Error("unexpected accounting request")
        }
        const { reservationID } = JSON.parse(init.body)
        return Response.json({ ok: true, reservationID, date: "2026-12-16" })
      },
    },
    observation: {
      client() { throw new Error("fixture receipt unavailable") },
      verifyWorkspace: pending,
    },
    async beforeDispatch() {},
    recovery: {
      active: () => false, pumping: () => false, pendingUpgrade: pending, pendingMaintenance: async () => mode === "maintenance",
      providerRepairPending: pending, workspacePending: pending, upgradePending: pending,
    },
    delivery: {
      async event() {}, async count() {},
      waitUntil(promise) { void promise.catch(() => {}) },
    },
  })
}

const [, , mode, directory, clock] = process.argv
const now = Number(clock)
Date.now = () => now

if (mode === "commit") await commitQueue(directory)
else {
  const host = await openFixture(directory, mode === "accept")
  try {
    // Opening the host alone must discover the wake. No manual tick or request.
    const progressed = await host.startup
    console.log(JSON.stringify({ progressed, dispatch: (await host.status()).dispatch }))
  } finally {
    await host.close()
  }
}
