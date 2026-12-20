import { expect } from "vitest"
import { mcpRoute } from "../../src/mcp"
import type { Env } from "../../src/env"
import { defaultConversationKey } from "./tenant-api-key"
import type { ConversationDeliveryControlsOptions } from "../../src/conversation/delivery-controls"
import { INTERRUPT_INTENT_KEY } from "../../src/conversation/permission-dispatch"
import type { BudgetReservation } from "../../src/conversation-state"
import type { ConversationAdmissions, ConversationAdmissionsOptions } from "../../src/conversation/admissions"
import type { ConversationBudgetReservationsOptions } from "../../src/conversation/budget-reservations"
import { env, runInDurableObject, SELF } from "cloudflare:test"
import { ConversationStore } from "../../src/state"

export const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext
export const allCaps = ["conversations:read", "conversations:submit", "conversations:control"] as const

export function runtime(overrides: Partial<Env> = {}): Env {
  return {
    MCP_ENABLED: "1",
    OPERATOR_TOKEN: "test-token",
    CONVERSATION: env.CONVERSATION,
    SETTINGS: env.SETTINGS,
    TENANCY: env.TENANCY,
    ...overrides,
  } as unknown as Env
}

export function rpc(body: unknown, token?: string, url = "https://harness.test/mcp") {
  return new Request(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  })
}

async function rpcResult(response: Response) {
  const raw = await response.text()
  expect(response.status, raw).toBe(200)
  return JSON.parse(raw.split("\n").find(line => line.startsWith("data: "))?.slice(6) ?? raw).result as {
    isError?: boolean
    structuredContent?: Record<string, unknown>
    content?: { text?: string }[]
  }
}

type ToolReply =
  | { kind: "error"; status: number; body: Record<string, unknown> }
  | { kind: "result"; status: 200; result: { isError?: boolean; structuredContent?: Record<string, unknown>; content?: { text?: string }[] } }

export async function mcpTool(token: string, name: string, args: object, overrides: Partial<Env> = {}): Promise<ToolReply> {
  const response = await mcpRoute(rpc({
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
  }, token), runtime(overrides), ctx) as Response
  if (response.status !== 200) return { kind: "error", status: response.status, body: await response.json() as Record<string, unknown> }
  return { kind: "result", status: 200, result: await rpcResult(response) }
}

export function toolText(reply: ToolReply): string {
  if (reply.kind === "error") return JSON.stringify(reply.body)
  return reply.result.content?.[0]?.text ?? JSON.stringify(reply.result)
}

export function toolValue(reply: ToolReply): Record<string, unknown> {
  if (reply.kind === "error" || reply.result.isError) throw new Error("tool failed: " + toolText(reply))
  return reply.result.structuredContent ?? {}
}

export function http(conv: string, token: string, path: string): Promise<Response> {
  return SELF.fetch(`https://harness.test/api/conversations/${encodeURIComponent(conv)}${path}`, {
    headers: { authorization: `Bearer ${token}` },
  })
}

export function post(conv: string, token: string, path: string, body: unknown): Promise<Response> {
  return SELF.fetch(`https://harness.test/api/conversations/${encodeURIComponent(conv)}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  })
}

export function conversation(name: string): string {
  return defaultConversationKey(`delegation:${name}:${crypto.randomUUID()}`)
}

export const goal = "Prepare the fixture report"
export const delegation = {
  version: 1,
  goal,
  context: [{ kind: "file", reference: "notes/fixture.md", content: "Synthetic notes" }],
  constraints: ["No network"],
  acceptanceCriteria: ["Report lists two items"],
  workspace: { class: "disposable" },
  policy: { actionGrants: ["read", "test"] },
}

export async function storageSnapshot(conv: string, turnID: string) {
  return runInDurableObject(env.CONVERSATION.getByName(conv), async (_instance, runtime) => {
    const state = await runtime.storage.get<{
      phase?: string; sessionID?: string; queue?: Array<{ turnID?: string }>; turns?: Array<{ id: string; state: string }>;
      budgetReservation?: BudgetReservation; workspaceRepository?: unknown; containerStarts?: number; turnKeys?: Record<string, unknown>;
    }>("state")
    const record = await runtime.storage.get<Record<string, unknown>>("delegationRecord:" + turnID)
    const events = await runtime.storage.list<Record<string, unknown>>({ prefix: "delegationEvent:" })
    return { state, record, interrupt: await runtime.storage.get(INTERRUPT_INTENT_KEY), events: [...events.values()] }
  })
}

export async function answerStorage(conv: string) {
  return runInDurableObject(env.CONVERSATION.getByName(conv), async (_instance, runtime) => {
    const receipts = await runtime.storage.list({ prefix: "answerReceipt:" })
    const intents = await runtime.storage.list({ prefix: "answerIntent:" })
    const state = await runtime.storage.get<{ pending?: Record<string, string> }>("state")
    return {
      receipts: [...receipts.keys()], receiptRecords: [...receipts.values()],
      intents: [...intents.keys()], pending: state?.pending ?? {},
    }
  })
}

export function deferred() {
  let resolve = () => {}
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

export async function patchState(conv: string, change: (state: Record<string, unknown>) => void) {
  await runInDurableObject(env.CONVERSATION.getByName(conv), async (_instance, runtime) => {
    const state = await runtime.storage.get<Record<string, unknown>>("state") ?? {}
    change(state)
    await runtime.storage.put("state", state)
  })
}

export type RuntimeOptions = {
  failReply?: boolean
  replyGate?: { entered: () => void; release: Promise<void> }
  storageFault?: { on: "put" | "list"; prefix: string }
  replyEffects?: unknown[]
}

export function faultyStorage(storage: DurableObjectStorage, fault: { on: "put" | "list"; prefix: string }): DurableObjectStorage {
  return new Proxy(storage, {
    get(target, property) {
      if (property === "put" && fault.on === "put") {
        return async (key: string, value: unknown) => {
          if (key.startsWith(fault.prefix)) throw new Error("synthetic receipt storage fault")
          return target.put(key, value)
        }
      }
      if (property === "list" && fault.on === "list") {
        return async (options?: { prefix?: string; limit?: number }) => {
          if ((options?.prefix ?? "").startsWith(fault.prefix)) throw new Error("synthetic receipt storage fault")
          return target.list(options)
        }
      }
      const value = Reflect.get(target, property, target)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}

export async function bindRuntime(conv: string, options: RuntimeOptions = {}) {
  const replies = options.replyEffects ?? []
  const secretForm = {
    id: "form-secret", sessionID: "ses_q", title: "Credential question",
    state: { status: "pending" },
    fields: [{
      key: "secret:provider:fixture:key", type: "string", title: "Fixture secret key",
      description: "private field description", default: "never-in-view",
    }],
  }
  const live = { id: "perm-1", sessionID: "ses_q", action: "shell", resources: ["echo"] }
  await runInDurableObject(env.CONVERSATION.getByName(conv), async (instance, runtime) => {
    const controlOptions = Reflect.get(Reflect.get(instance, "controlPlane"), "options") as {
      withClient: unknown; withWarmClient: unknown; scheduleObservation: unknown; writeSecret: unknown; storage?: DurableObjectStorage
    }
    const client = {
      permission: {
        list: async () => [live],
        get: async ({ requestID }: { requestID: string }) => ({ ...live, id: requestID }),
        reply: async (value: unknown) => {
          if (options.failReply) throw new Error("synthetic ambiguous permission reply")
          if (options.replyGate) {
            options.replyGate.entered()
            await options.replyGate.release
          }
          replies.push(value)
        },
      },
      session: {
        form: {
          list: async () => [{ id: secretForm.id }],
          get: async ({ formID }: { formID: string }) => ({ ...secretForm, id: formID }),
          reply: async () => {},
          cancel: async () => {},
        },
      },
    }
    controlOptions.withClient = async <T>(task: (value: typeof client) => Promise<T>) => task(client)
    controlOptions.withWarmClient = controlOptions.withClient
    controlOptions.scheduleObservation = async () => {}
    controlOptions.writeSecret = async () => {}
    if (options.storageFault) controlOptions.storage = faultyStorage(runtime.storage, options.storageFault)
  })
  return replies
}

export async function installRuntime(conv: string, turnID: string, options: RuntimeOptions = {}) {
  const replies = await bindRuntime(conv, options)
  await runInDurableObject(env.CONVERSATION.getByName(conv), async (_instance, runtime) => {
    const store = new ConversationStore(runtime.storage)
    await store.transitionTurn(turnID, { state: "running", sessionID: "ses_q" })
    await store.patch({ phase: "running", sessionID: "ses_q", turnID, pending: { "perm-1": "ses_q" } })
  })
  return replies
}

export async function drainDelegation(conv: string, boundary: "preflight" | "session" | "reserve" | "lost-grant" | "accepted",
  { entered, resume }: { entered: () => void; resume: Promise<void> }, effects: string[]) {
  await runInDurableObject(env.CONVERSATION.getByName(conv), async (instance, runtime) => {
    const store = new ConversationStore(runtime.storage)
    const head = (await store.get()).queue?.[0]
    if (!head) throw new Error("missing delegated head")
    await store.updateQueueHead(head.id, { nextAttemptAt: 0 })
    const admissions = Reflect.get(instance, "admissions") as ConversationAdmissions
    const options = Reflect.get(admissions, "options") as ConversationAdmissionsOptions
    const budget = Reflect.get(options.budgetReservations, "options") as ConversationBudgetReservationsOptions
    const settings = budget.settings()
    const pause = async () => { entered(); await resume }
    const original = { quota: options.quota, session: options.session, prompt: options.prompt }
    const originalSettings = budget.settings
    const beforeDispatch = budget.beforeDispatch
    try {
      options.quota = { async preflight() {
        if (boundary === "preflight") await pause()
        return { kind: "skipped" }
      } }
      options.session = { ...options.session, async ensure() {
        effects.push("session")
        if (boundary === "session") await pause()
        await store.patch({ sessionID: "ses_early" })
        return "ses_early"
      }, async baseline() { return undefined } }
      budget.beforeDispatch = async () => {}
      options.prompt = async (_session, _text, operationID) => {
        effects.push(`prompt:${operationID}`)
        if (boundary === "accepted") await pause()
        throw new Error("lost prompt acknowledgement")
      }
      if (boundary === "accepted") {
        const controls = Reflect.get(Reflect.get(instance, "deliveryControls"), "options") as ConversationDeliveryControlsOptions
        controls.runtimeAvailable = () => true
        controls.interrupt = async sessionID => {
          effects.push(`interrupt:${sessionID}`)
          throw new Error("lost interrupt acknowledgement")
        }
      }
      budget.settings = () => ({ fetch: async (input, init) => {
        const response = await settings.fetch(input, init)
        if (String(input).endsWith("/usage/reserve")) {
          if (!response.ok) throw new Error("fixture grant refused")
          effects.push("reserve")
          if (boundary === "reserve" || boundary === "lost-grant") await pause()
          if (boundary === "lost-grant") throw new Error("lost grant acknowledgement")
        }
        return response
      } })
      await admissions.drainQueue()
      await admissions.drainQueue()
    } finally {
      Object.assign(options, original)
      budget.settings = originalSettings
      budget.beforeDispatch = beforeDispatch
    }
  })
}
