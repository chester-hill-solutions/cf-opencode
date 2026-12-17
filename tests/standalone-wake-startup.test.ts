import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openStandaloneConversationStorage, provisionStandaloneConversationStorage } from "../scripts/standalone-conversation-storage"
import { openStandaloneFetch } from "../scripts/standalone-fetch"
import { standaloneSessionJobs } from "../scripts/standalone-session-jobs"
import { prepareObservation } from "../scripts/standalone-session-recovery"
import { verifySessionOwner } from "../src/conversation/session-owner"
import { ConversationStore } from "../src/state"
import { conversationKey } from "../src/tenancy"
import { newTurn } from "../src/turns"
import { agentSettingsName } from "../src/vault"
import { localName, origin } from "./fixtures/fetch-session"

const sessionID = "ses_shared"
const pending = async () => false
function unexpected(): never { throw new Error("Receipt recovery needs only session history") }

async function seed(directory: string, tenantID: string) {
  const agent = { tenantID, agentID: "default" }
  const key = conversationKey(agent, localName)
  const ledger = await openStandaloneConversationStorage(directory, key)
  const reservationID = "operation-" + tenantID
  const date = "2026-12-17"
  const turn = newTurn({ delivery: "queue", digest: "synthetic", state: "dispatched" })
  try {
    await verifySessionOwner(ledger, true)
    const wake = await ledger.transaction(async tx => {
      await new ConversationStore(tx).patch({
        phase: "admitting", sessionID, turnID: turn.id, runStartedAt: 1,
        budgetReservation: { reservationID, date, dispatched: true },
        turns: [{ ...turn, startedAt: 1, sessionID, reservationID, runtimeGeneration: "original" }],
      })
      const jobs = standaloneSessionJobs(tx)
      await jobs.observe(0, { sessionID, reservationID, reservationDate: date })
      return jobs.next()
    })
    if (!wake) throw new Error("Missing committed observation")
    return { agent, key, wake, turnID: turn.id, receipt: { type: "user", sessionID, id: `msg_${reservationID}` } }
  } finally {
    await ledger.close()
  }
}

type Seed = Awaited<ReturnType<typeof seed>>

function binding(directory: string, { agent }: Seed, context: (id: string) => Promise<unknown[]>) {
  return {
    agent, localName, developerToken: "fixture-" + agent.tenantID,
    session: {
      stateDirectory: directory, workspaceDirectory: directory,
      observation: { client: unexpected, verifyWorkspace: unexpected },
      openCode: { createSession: unexpected, getSession: unexpected, context, prompt: unexpected },
      beforeDispatch: unexpected,
      recovery: { active: () => false, pumping: () => false, pendingUpgrade: pending,
        providerRepairPending: pending, workspacePending: pending, upgradePending: pending },
    },
  }
}

async function inspect(directory: string, seed: Seed) {
  const ledger = await openStandaloneConversationStorage(directory, seed.key)
  try {
    return await ledger.transaction(async tx => {
      const turn = await new ConversationStore(tx).getTurn(seed.turnID)
      return { state: turn?.state, wake: await standaloneSessionJobs(tx).next() }
    })
  } finally {
    await ledger.close()
  }
}

test("Fetch startup discovers unopened bound wakes without requests and fences the pre-restart token", async () => {
  const directory = await mkdtemp(join(tmpdir(), "fetch-wakes-"))
  try {
    await provisionStandaloneConversationStorage(directory)
    const a = await seed(directory, "first")
    const b = await seed(directory, "second")
    const settings = new Map([a, b].map(({ agent }) => [agentSettingsName(agent), { fetch: unexpected }]))
    const reads: string[] = []
    const first = binding(directory, a, async id => {
      reads.push("first:" + id)
      return [b.receipt] // Same local name and session ID, wrong operation.
    })
    const second = binding(directory, b, async id => {
      reads.push("second:" + id)
      return [b.receipt]
    })
    // Hold a real receipt completion across the owner change. Only A has been opened.
    const old = await openStandaloneConversationStorage(directory, a.key)
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const late = prepareObservation({ ...old.storage, transaction: old.transaction }, a.wake, async () => {
      entered.resolve()
      await release.promise
      return [a.receipt]
    }, new AbortController().signal)
    try {
      await entered.promise
      // A Settings handle and durable data alone must not authorize B.
      const initial = await openStandaloneFetch({ origin, bindings: [first], settings })
      await initial.close()
      expect(reads).toEqual(["first:" + sessionID])
      expect(await inspect(directory, b)).toEqual({ state: "dispatched", wake: b.wake })
      const deferred = await inspect(directory, a)
      expect(deferred).toMatchObject({ state: "dispatched", wake: { payload: { reason: "dispatch-outcome-unknown" } } })

      const restarted = await openStandaloneFetch({ origin, bindings: [first, second], settings })
      try {
        expect(reads).toEqual(["first:" + sessionID, "second:" + sessionID])
        release.resolve()
        expect(await late).toBe("stale")
        expect(await inspect(directory, a)).toEqual(deferred)
        const recovered = await inspect(directory, b)
        expect(recovered).toMatchObject({ state: "running", wake: { payload: { reason: "dispatch-reconciled" } } })
        const ledger = await openStandaloneConversationStorage(directory, b.key)
        try {
          const accepted = await ledger.transaction(tx => standaloneSessionJobs(tx).acknowledge(b.wake.kind, b.wake.token))
          expect(accepted).toBe(false)
        } finally {
          await ledger.close()
        }
        expect(await inspect(directory, b)).toEqual(recovered)
      } finally {
        await restarted.close()
      }
    } finally {
      release.resolve()
      await late.finally(() => old.close())
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
