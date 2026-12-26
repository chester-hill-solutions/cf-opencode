import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { BudgetSettingsPort } from "../../../src/conversation/budget-reservations"
import { handleSettingsAccountingRequest } from "../../../src/settings-usage-ledger"
import type { SettingsReservationStorage } from "../../../src/settings-reservations"
import {
  openStandaloneConversationStorage,
  provisionStandaloneConversationStorage,
} from "../../../scripts/standalone-conversation-storage"
import {
  openStandaloneSessionAdmission,
  type StandaloneSessionAdmission,
  type StandaloneOpenCodeAdmissionPort,
} from "../../../scripts/standalone-session-admission"
import { SESSION_OWNER_KEY } from "../../../src/conversation/session-owner"
import type { ConversationState } from "../../../src/state"

async function privateDirectory(): Promise<string> {
  return mkdtemp(join(tmpdir(), "standalone-session-admission-"))
}

function settingsStorage(handle: Awaited<ReturnType<typeof openStandaloneConversationStorage>>): SettingsReservationStorage {
  return {
    transaction: callback => handle.transaction(tx => callback({
      get: <T>(key: string) => tx.get<T>(key),
      list: <T>(options: { prefix?: string; limit?: number }) => tx.list<T>(options),
      put: (key: string, value: unknown) => tx.put(key, value),
      async delete(key: string) { await tx.delete(key) },
    })),
  }
}

async function expectQueueOnly(host: StandaloneSessionAdmission) {
  for (const delivery of ["steer", "interrupt"] as const) {
    const refused = await host.message({ text: "Please review the current workspace", idempotencyKey: "fixture-key", delivery })
    expect(refused.status).toBe(400)
    expect(await refused.json()).toMatchObject({ error: "only queued HTTP messages are supported" })
  }
}

test("ordinary HTTP admission uses SQLite state, portable Settings accounting and stable OpenCode prompt ID (mocked OpenCode port)", async () => {
  const conversationDirectory = await privateDirectory()
  const settingsDirectory = await privateDirectory()
  const conversationID = "conversation-standalone-admission-fixture"
  const sessionID = "ses_standalone_fixture"
  const promptCalls: Array<{ sessionID: string; text: string; id: string }> = []
  let holdContext = false
  let contextStarted = () => {}
  let releaseContext = () => {}
  const contextBarrier = new Promise<void>(resolve => { releaseContext = resolve })
  const contextReadStarted = new Promise<void>(resolve => { contextStarted = resolve })
  let settingsHandle: Awaited<ReturnType<typeof openStandaloneConversationStorage>> | undefined
  let host: StandaloneSessionAdmission | undefined
  let inspector: Awaited<ReturnType<typeof openStandaloneConversationStorage>> | undefined
  const context: unknown[] = [
    { id: "assistant-before-turn", type: "assistant", content: [{ type: "tool", id: "call-stale" }] },
  ]
  const openCode: StandaloneOpenCodeAdmissionPort = {
    async createSession() { return { id: sessionID } },
    async getSession(id) { return { id } },
    async context() {
      if (holdContext) {
        contextStarted()
        await contextBarrier
      }
      return context
    },
    async prompt(id, text, input) {
      promptCalls.push({ sessionID: id, text, id: input.id })
      context.push({ id: input.id, type: "user", text })
      context.push({ id: "assistant-current-turn", type: "assistant", content: [{ type: "tool", id: "call-current" }] })
      return { accepted: true }
    },
  }

  try {
    await provisionStandaloneConversationStorage(conversationDirectory)
    await provisionStandaloneConversationStorage(settingsDirectory)
    settingsHandle = await openStandaloneConversationStorage(settingsDirectory, "settings-global")
    await settingsHandle.storage.put("settings", { dailyBudgetUSD: 1 })
    const authority = settingsStorage(settingsHandle)
    const settings: BudgetSettingsPort = {
      async fetch(input, init) {
        const request = new Request(input, init)
        const response = await handleSettingsAccountingRequest(request, authority, {})
        return response ?? Response.json({ error: "settings route not found" }, { status: 404 })
      },
    }
    host = await openStandaloneSessionAdmission({
      stateDirectory: conversationDirectory,
      conversationID,
      workspaceDirectory: "/private/tmp/standalone-workspace",
      openCode,
      settings,
      async beforeDispatch() {},
      recovery: {
        active: () => false,
        pumping: () => false,
        pendingUpgrade: async () => false,
        pendingMaintenance: async () => false,
        providerRepairPending: async () => false,
        workspacePending: async () => false,
        upgradePending: async () => false,
      },
      delivery: {
        async event() {},
        async count() {},
        waitUntil(promise) { void promise.catch(() => {}) },
      },
    })
    inspector = await openStandaloneConversationStorage(conversationDirectory, conversationID)

    await expect(host.observe()).rejects.toThrow("Standalone capability is unsupported: turn-observation")
    const rejected = await host.message({ text: "unsupported", delivery: "interrupt", nativeCheckGrant: "workspace-test-v1" })
    expect(rejected.status).toBe(400)
    expect((await host.message({ text: "write grant without host", idempotencyKey: "no-writer",
      nativeCheckGrant: { scope: "workspace-write-v1", paths: ["README.md"] } })).status).toBe(409)
    expect((await host.message({ text: "read only native grant", idempotencyKey: "read-only",
      nativeCheckGrant: "workspace-test-v1" })).status).toBe(409)
    expect(await host.status()).toEqual({ phase: "idle", queuedCount: 0 })
    expect(await inspector.storage.get(SESSION_OWNER_KEY)).toBeUndefined()
    expect(promptCalls).toHaveLength(0)

    const accepted = await host.message({ text: "Please review the current workspace", transport: "http", idempotencyKey: "fixture-key" })
    expect(accepted.status).toBe(200)
    const body = await accepted.json() as { ok: boolean; sessionID: string; turn: { id: string } }
    expect(body.ok).toBe(true)
    expect(body.sessionID).toBe(sessionID)
    expect(promptCalls).toHaveLength(1)
    const promptCall = promptCalls[0]
    if (!promptCall) throw new Error("OpenCode prompt was not sent")
    expect(promptCall.id).toMatch(/^msg_[A-Za-z0-9_-]+$/)
    expect(promptCall.sessionID).toBe(sessionID)

    const reservationID = promptCall.id.slice("msg_".length)
    const hold = await settingsHandle.storage.get<{ conversationID: string; reservationID: string; date: string }>(`reservation:${conversationID}`)
    expect(hold?.conversationID).toBe(conversationID)
    expect(hold?.reservationID).toBe(reservationID)
    expect(hold?.costUSD).toBe(0.1)
    expect(hold?.date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    const status = await host.status()
    expect(status.sessionID).toBe(sessionID)
    expect(status.turnID).toBe(body.turn.id)

    const owner = await host.activeToolOwner({ sessionID, messageID: "assistant-current-turn", callID: "call-current" })
    expect(owner).toEqual({ operationID: reservationID, reservationID, sessionID, turnID: body.turn.id })
    expect(await host.activeToolOwner({ sessionID, messageID: "assistant-before-turn", callID: "call-stale" })).toBeUndefined()
    expect(await host.activeToolOwner({ sessionID: "ses-other", messageID: "assistant-current-turn", callID: "call-current" })).toBeUndefined()

    holdContext = true
    const delayedOwner = host.activeToolOwner({ sessionID, messageID: "assistant-current-turn", callID: "call-current" })
    await contextReadStarted
    const state = await inspector.storage.get<ConversationState>("state")
    if (!state) throw new Error("durable conversation state is missing")
    await inspector.storage.put("state", { ...state, phase: "idle", turnID: undefined, budgetReservation: undefined })
    releaseContext()
    holdContext = false
    expect(await delayedOwner).toBeUndefined()

    const replay = await host.message({ text: "Please review the current workspace", idempotencyKey: "fixture-key" })
    expect(replay.status).toBe(200)
    expect((await replay.json() as { replayed?: boolean }).replayed).toBe(true)
    expect(promptCalls).toHaveLength(1)

    const changedReplay = await host.message({ text: "Please delete the current workspace", idempotencyKey: "fixture-key" })
    expect(changedReplay.status).toBe(409)
    await expectQueueOnly(host)
    expect(promptCalls).toHaveLength(1)
    expect(await settingsHandle.storage.get(`reservation:${conversationID}`)).toEqual(hold)
  } finally {
    await inspector?.close()
    await host?.close()
    await settingsHandle?.close()
    await rm(conversationDirectory, { recursive: true, force: true })
    await rm(settingsDirectory, { recursive: true, force: true })
  }
})
