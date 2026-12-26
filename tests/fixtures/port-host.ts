import { appendFileSync, readFileSync } from "node:fs"
import { join } from "node:path"
import assert from "node:assert/strict"
import { openStandaloneConversationStorage } from "../../scripts/standalone-conversation-storage"
import { standaloneSettingsHandle } from "../../scripts/standalone-settings-authority"
import { openStandaloneFetch } from "../../scripts/standalone-fetch"
import { standaloneSessionJobs } from "../../scripts/standalone-session-jobs"
import { makeClient } from "../../src/opencode"
import { handleSettingsAccountingRequest } from "../../src/settings-usage-ledger"
import { ConversationStore } from "../../src/state"
import type { ConversationEvent } from "../../src/events"
import { conversationKey } from "../../src/tenancy"
import { agentSettingsName, type SettingsHandle } from "../../src/vault"
import { qualificationLedger } from "../../test/helpers/qualification-ledger"
import { usageLogResponse, type UsageLogMessage } from "../../test/helpers/usage-log"
import { input, localName, origin, sessionMessages, sessionRequest } from "./fetch-session"

const pending = async () => false
export type PortProviderState = {
  approved: boolean; expired: boolean; lostReply: boolean; missing: boolean
  prompts: number; replies: number; liveGets: number; readerToken: string; permissionToken: string
}
export const permissionProvider = (): PortProviderState => ({
  approved: false, expired: false, lostReply: false, missing: false,
  prompts: 0, replies: 0, liveGets: 0, readerToken: crypto.randomUUID(), permissionToken: crypto.randomUUID(),
})
export const token = (tenant: string) => "fixture-" + tenant
export const accepted = (directory: string, tenant: string) => join(directory, tenant + ".accepted")

const permissionNotFound = () => Response.json({ _tag: "PermissionNotFoundError", requestID: "req_once", message: "gone" }, { status: 404 })

function permissionPending(provider: PortProviderState) {
  return !provider.approved && !provider.expired && !provider.missing
}

async function replyApprovalPermission(request: Request, provider: PortProviderState) {
  const body = await request.json() as { decision?: unknown }
  provider.replies++
  if (provider.expired) return permissionNotFound()
  if (provider.lostReply) {
    provider.lostReply = false
    provider.missing = true
    throw new Error("Lost permission acknowledgement")
  }
  provider.approved = body.decision === "once"
  return new Response(null, { status: 204 })
}

async function approvalPermissionRequest(request: Request, path: string, sessionID: string, provider: PortProviderState) {
  if (path.endsWith("/permission") && request.method !== "POST") return Response.json({ data: permissionPending(provider) ? [{
    id: "req_once", action: "fixture.read", resources: [input.text],
  }] : [] })
  if (path.endsWith("/permission/req_once") && request.method !== "POST") {
    provider.liveGets++
    if (provider.expired || provider.missing) return permissionNotFound()
    return Response.json({ data: { id: "req_once", sessionID, action: "fixture.read", resources: [input.text] } })
  }
  if (!path.endsWith("/permission/req_once/reply")) return undefined
  return replyApprovalPermission(request, provider)
}

async function approvalObservation(request: Request, options: {
  tenant: string
  sessionID: string
  directory: string
  provider: PortProviderState
}): Promise<Response | undefined> {
  const { tenant, sessionID, directory, provider } = options
  if (tenant !== "default") return undefined
  const path = new URL(request.url).pathname
  const permissionResponse = await approvalPermissionRequest(request, path, sessionID, provider)
  if (permissionResponse) return permissionResponse
  const promptID = readFileSync(accepted(directory, tenant), "utf8").trim()
  const messages: UsageLogMessage[] = provider.approved ? sessionMessages(tenant, promptID) : [
    { id: promptID, type: "user", content: [{ type: "text", text: input.text }] },
    { id: "tool-step", type: "assistant", finish: "tool-calls", cost: 0,
      tokens: { input: 1, output: 1 }, content: [{ type: "text", text: "waiting for approval" }] },
  ]
  if (path.endsWith("/log")) return usageLogResponse(request, sessionID, messages)
  if (path.endsWith("/context")) return Response.json({ data: messages })
  throw new Error("Unexpected approval fixture request")
}

// Same deployment inventory at every boot. No receipt, queue key, deadline
// or selected actor is passed back to the scheduler.
export async function launch(directory: string, mode: "submit" | "interrupt" | "settle" | "unknown" | "approval" | "queue-capacity" | "queue-drain" | "budget-race", provider = permissionProvider()) {
  let interrupted = 0
  const settings = new Map<string, SettingsHandle>()
  const sharedName = agentSettingsName({ tenantID: "default", agentID: "default" })
  const shared = mode === "budget-race"
    ? await openStandaloneConversationStorage(directory, sharedName)
    : undefined
  if (shared) {
    await shared.storage.put("settings", { dailyBudgetUSD: 0.1 })
    settings.set(sharedName, standaloneSettingsHandle(shared))
  }
  const scopes = await Promise.all(["default", "second"].map(async suffix => {
    const tenant = shared ? "default" : suffix
    const scopeName = shared ? localName + ":" + suffix : localName
    const agent = { tenantID: tenant, agentID: "default" }
    const address = conversationKey(agent, scopeName)
    const name = agentSettingsName(agent)
    const ledger = shared ?? await openStandaloneConversationStorage(directory, name)
    const actor = await openStandaloneConversationStorage(directory, address)
    if (["submit", "approval", "queue-capacity"].includes(mode)) await ledger.storage.put("settings", { dailyBudgetUSD: 1 })
    if (!shared) settings.set(name, {
      async fetch(url, init) {
        const request = new Request(String(url), init)
        const response = await handleSettingsAccountingRequest(request, {
          transaction: run => ledger.transaction(tx => run({ ...tx, async delete(key) { await tx.delete(key) } })),
        }, {}) ?? new Response(null, { status: 404 })
        if (new URL(request.url).pathname === "/usage/reserve") {
          const { reservationID, date } = await response.clone().json() as { reservationID: string; date: string }
          const owner = { reservationID, date, conversationID: address }
          qualificationLedger(await ledger.transaction(tx => tx.list({ limit: 1000 })), owner, "held")
          appendFileSync(join(directory, tenant + ".reserved"), JSON.stringify(owner) + "\n")
        }
        return response
      },
    })
    // Maintenance clears between immediate claim and the queue fallback.
    let maintenance = mode === "submit"
    const sessionID = "ses_" + suffix
    const session = {
      stateDirectory: directory, workspaceDirectory: directory,
      recovery: {
        active: () => false, pumping: () => false, pendingUpgrade: pending, providerRepairPending: pending,
        workspacePending: pending, upgradePending: pending,
        async pendingMaintenance() {
          const blocked = maintenance
          maintenance = false
          return blocked
        },
      },
      async beforeDispatch() {},
      openCode: {
        async createSession() {
          if (mode === "queue-capacity") throw new Error("container capacity reached")
          return { id: sessionID }
        },
        async getSession(id: string) { return { id } },
        async context() { return [] },
        async prompt(id: string, text: string, options: { id: string }) {
          assert.equal(id, sessionID)
          assert.equal(text, input.text)
          const observation = await actor.transaction(async tx => (await standaloneSessionJobs(tx).pending()).find(job => job.kind === "turn:observe"))
          assert(observation && options.id === "msg_" + observation.payload.reservationID)
          appendFileSync(join(directory, suffix + ".observation"), JSON.stringify(observation))
          appendFileSync(accepted(directory, suffix), options.id + "\n")
          if (mode === "approval" && tenant === "default") provider.prompts++
          if (mode === "interrupt" && import.meta.main) {
            if (++interrupted === 2) process.kill(process.pid, "SIGKILL")
            await new Promise<never>(() => {})
          }
          return { accepted: true }
        },
      },
      observation: {
        verifyWorkspace: async () => true,
        client: () => makeClient(async (url, init) => {
          const path = new URL(url instanceof Request ? url.url : url).pathname
          if (mode === "approval") return await approvalObservation(url instanceof Request ? new Request(url, init) : new Request(String(url), init), { tenant, sessionID, directory, provider })
            ?? Response.json({ data: [] })
          if (mode !== "settle" && mode !== "queue-drain") throw new Error("No external receipt")
          if (path.endsWith("/permission")) return Response.json({ data: [] })
          const messages = sessionMessages(tenant, readFileSync(accepted(directory, tenant), "utf8").trim())
          if (path.endsWith("/log")) return usageLogResponse(url, sessionID, messages)
          if (path.endsWith("/context")) return Response.json({ data: messages })
          throw new Error("Unexpected observation")
        }),
      },
    }
    return {
      tenant, actor, address, ledger, suffix,
      binding: {
        agent, localName: scopeName, developerToken: token(suffix), readerToken: suffix === "default" ? provider.readerToken : crypto.randomUUID(),
        controlToken: crypto.randomUUID(),
        ...(mode === "approval" && tenant === "default" ? { permissionToken: provider.permissionToken } : {}),
        session,
      },
    }
  }))
  const host = await openStandaloneFetch({ origin, settings, bindings: scopes.map(scope => scope.binding) })
  return {
    scopes, fetch: host.fetch,
    emit(tenant: string, event: ConversationEvent) {
      const scope = scopes.find(item => item.tenant === tenant)
      if (!scope) throw new Error("Missing event fixture scope")
      const deliver = host.delivery(scope.address)
      if (!deliver) throw new Error("Missing event fixture delivery")
      return deliver(event)
    },
    async close() {
      await host.close()
      await Promise.all(scopes.map(scope => scope.actor.close()))
      await Promise.all([...new Set(scopes.map(scope => scope.ledger))].map(ledger => ledger.close()))
    },
  }
}

export async function launchBudgetRace(directory: string) {
  const host = await launch(directory, "budget-race")
  const scopes = host.scopes
  const scopeAt = (index: number) => {
    const scope = scopes[index]
    if (!scope) throw new RangeError("Unknown budget-race conversation")
    return scope
  }
  return {
    identity: { host: "bun" as const, tenant: "default" as const, conversationID: scopeAt(0).address },
    async submit(index: number) {
      const scope = scopeAt(index)
      return host.fetch(sessionRequest("default", scope.binding.developerToken, "messages", {
        name: scope.binding.localName, body: input,
      }))
    },
    async inspect(index: number) {
      const scope = scopeAt(index)
      const state = await new ConversationStore(scope.actor.storage).get()
      const rows = await scope.ledger.transaction(tx => tx.list({ limit: 1000 }))
      const path = accepted(directory, scope.suffix)
      const promptIDs = await Bun.file(path).exists()
        ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean) : []
      return { conversationID: scope.address, promptIDs, state, rows }
    },
    close: () => host.close(),
  }
}

if (import.meta.main) {
  const [, , directory, mode] = process.argv
  assert(directory && (mode === "submit" || mode === "interrupt"))
  const host = await launch(directory, mode)
  if (mode === "submit") {
    for (const { tenant, actor } of host.scopes) {
      const unsupported = await host.fetch(sessionRequest(tenant, token(tenant), "messages", { body: { ...input, replaceQueue: true } }))
      assert.equal(unsupported.status, 400)
      assert.deepEqual(await unsupported.json(), { ok: false, error: "unsupported message capability" })
      const response = await host.fetch(sessionRequest(tenant, token(tenant), "messages", { body: input }))
      assert.equal(response.status, 202)
      const receipt = await response.json() as { turn: { id: string }; queue: { id: string } }
      const state = await new ConversationStore(actor.storage).get()
      const wake = await actor.transaction(tx => standaloneSessionJobs(tx).next())
      assert(wake && wake.kind === "admission:retry")
      assert.equal(wake.payload.queueID, receipt.queue.id)
      assert.equal(state.queue?.[0]?.turnID, receipt.turn.id)
      assert.equal(state.queue?.[0]?.id, receipt.queue.id)
      const turn = state.turns?.[0]
      assert(turn && turn.id === receipt.turn.id)
      appendFileSync(join(directory, tenant + ".receipt"), JSON.stringify({ turn, wake }))
    }
    process.kill(process.pid, "SIGKILL")
  }
  // Keep the disposable child alive for the host's unref'ed scheduler.
  await new Promise(resolve => setTimeout(resolve, 12_000))
  throw new Error("No interruption")
}
