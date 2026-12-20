import { env, runInDurableObject } from "cloudflare:test"
import { ConversationStore } from "../../src/state"

export async function storageSnapshot(conv: string, turnID: string) {
  return runInDurableObject(env.CONVERSATION.getByName(conv), async (_instance, runtime) => {
    const state = await runtime.storage.get<{
      phase?: string; sessionID?: string; queue?: Array<{ turnID?: string }>; turns?: Array<{ id: string; state: string }>;
      budgetReservation?: unknown; workspaceRepository?: unknown; containerStarts?: number; turnKeys?: Record<string, unknown>;
    }>("state")
    const record = await runtime.storage.get<Record<string, unknown>>("delegationRecord:" + turnID)
    const events = await runtime.storage.list<Record<string, unknown>>({ prefix: "delegationEvent:" })
    return { state, record, events: [...events.values()] }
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
