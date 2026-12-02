import { describe, expect, it } from "vitest"
import { env, runInDurableObject } from "cloudflare:test"
import { ConversationControlPlane } from "../src/conversation/control-plane"
import { ConversationStore } from "../src/state"
import type { Form } from "../src/slack-forms"
import type { makeClient } from "../src/opencode"

type Client = ReturnType<typeof makeClient>

function makeControlPlane(
  runtime: DurableObjectState,
  options: {
    pendingUpgrade?: () => Promise<boolean>
    upstreamCalls?: { count: number }
    writeSecret?: (key: string, value: string) => Promise<void>
  } = {},
) {
  const upstreamCalls = options.upstreamCalls ?? { count: 0 }
  const store = new ConversationStore(runtime.storage)
  return {
    store,
    upstreamCalls,
    control: new ConversationControlPlane({
      storage: runtime.storage,
      store,
      withClient: async <T>(_fn: (client: Client) => Promise<T>): Promise<T> => {
        upstreamCalls.count++
        throw new Error("unexpected upstream call")
      },
      withWarmClient: async <T>(_fn: (client: Client) => Promise<T>): Promise<T> => { throw new Error("warm runtime unavailable") },
      withAdmissionLock: async <T>(task: () => Promise<T>) => task(),
      hasPendingRuntimeUpgrade: options.pendingUpgrade ?? (async () => false),
      scheduleObservation: async () => {},
      writeSecret: options.writeSecret ?? (async () => {}),
    }),
  }
}

describe("ConversationControlPlane", () => {
  it("serializes concurrent token creation and preserves the token across service instances", async () => {
    const stub = env.CONVERSATION.getByName("C1:control-plane-token")
    const result = await runInDurableObject(stub, async (_instance, runtime) => {
      const first = makeControlPlane(runtime)
      const second = makeControlPlane(runtime)
      const tokens = await Promise.all(Array.from({ length: 20 }, (_, index) =>
        (index % 2 ? first.control : second.control).token(),
      ))
      const stored = await runtime.storage.get<string>("controlToken")
      const reloaded = makeControlPlane(runtime).control
      const sameAfterReload = await reloaded.token()

      first.control.clearCache()
      await runtime.storage.delete("controlToken")
      const replaced = await first.control.token()
      return {
        tokens,
        stored,
        sameAfterReload,
        cached: reloaded.cachedToken,
        replaced,
        replacementStored: await runtime.storage.get<string>("controlToken"),
      }
    })

    expect(new Set(result.tokens).size).toBe(1)
    expect(result.tokens[0]).toMatch(/^[a-f0-9]{64}$/)
    expect(result.stored).toBe(result.tokens[0])
    expect(result.sameAfterReload).toBe(result.stored)
    expect(result.cached).toBe(result.stored)
    expect(result.replaced).not.toBe(result.stored)
    expect(result.replacementStored).toBe(result.replaced)
  })

  it("does not call OpenCode for denied permissions, unknown requests, or stale forms", async () => {
    const stub = env.CONVERSATION.getByName("C1:control-plane-stale")
    const result = await runInDurableObject(stub, async (_instance, runtime) => {
      const calls = { count: 0 }
      const denied = makeControlPlane(runtime, {
        pendingUpgrade: async () => true,
        upstreamCalls: calls,
      }).control
      const deniedPermission = await denied.onPermission({
        requestID: "permission-1",
        decision: "reject",
        sessionID: "ses_current",
      })

      const active = makeControlPlane(runtime, { upstreamCalls: calls })
      await active.store.rememberPermission("permission-2", "ses_current")
      await runtime.storage.put("state", {
        phase: "idle",
        sessionID: "ses_current",
        slack: { channel: "C_CURRENT" },
        seen: [],
        pending: {},
      })
      const unknownPermission = await active.control.onPermission({
        requestID: "permission-missing",
        decision: "reject",
      })
      const staleForm = await active.control.onSlackForm({
        sessionID: "ses_old",
        formID: "form-1",
        channel: "C_CURRENT",
        cancel: true,
      })
      return {
        denied: { status: deniedPermission.status, body: await deniedPermission.json() },
        unknown: { status: unknownPermission.status, body: await unknownPermission.json() },
        stale: { status: staleForm.status, body: await staleForm.json() },
        calls: calls.count,
      }
    })

    expect(result.denied).toEqual({ status: 409, body: { error: "runtime upgrade is pending" } })
    expect(result.unknown).toEqual({ status: 404, body: { ok: false, error: "unknown request" } })
    expect(result.stale).toEqual({ status: 409, body: { error: "stale question or wrong channel" } })
    expect(result.calls).toBe(0)
  })
})


describe("credential requests", () => {
  const secretForm = {
    id: "form-secret",
    sessionID: "ses_q",
    title: "Connect Resend",
    state: { status: "pending" },
    fields: [{ key: "secret:provider:resend:apiKey", type: "string", title: "Resend API key", required: true }],
  } as unknown as Form

  function client(replies: Array<Record<string, unknown>>, form: Form = secretForm): Client {
    return {
      permission: { list: async () => [], reply: async () => {} },
      session: {
        form: {
          list: async () => [{ id: form.id }],
          get: async () => form,
          reply: async ({ answer }: { answer: Record<string, unknown> }) => { replies.push(answer) },
          cancel: async () => {},
        },
      },
    } as unknown as Client
  }

  function controlPlaneFor(
    runtime: DurableObjectState,
    upstream: Client,
    writes: Array<[string, string]>,
  ) {
    return new ConversationControlPlane({
      storage: runtime.storage,
      store: new ConversationStore(runtime.storage),
      withClient: async <T>(fn: (value: Client) => Promise<T>): Promise<T> => fn(upstream),
      withWarmClient: async <T>(fn: (value: Client) => Promise<T>): Promise<T> => fn(upstream),
      withAdmissionLock: async <T>(task: () => Promise<T>) => task(),
      hasPendingRuntimeUpgrade: async () => false,
      scheduleObservation: async () => {},
      writeSecret: async (key, value) => { writes.push([key, value]) },
    })
  }

  it("writes a secret answer and replies with a vault reference", async () => {
    const stub = env.CONVERSATION.getByName("control-plane:secret-seal")
    const result = await runInDurableObject(stub, async (_instance, runtime) => {
      const writes: Array<[string, string]> = []
      const replies: Array<Record<string, unknown>> = []
      await runtime.storage.put("state", { phase: "running", sessionID: "ses_q", turnID: "turn_1", pending: {} })
      await controlPlaneFor(runtime, client(replies), writes).replyToForm(
        "ses_q",
        "form-secret",
        { "secret:provider:resend:apiKey": "re_secret_value" },
        "turn_1",
      )
      return { writes, replies }
    })

    expect(result.writes).toEqual([["provider:resend:apiKey", "re_secret_value"]])
    expect(result.replies).toEqual([{ "secret:provider:resend:apiKey": "vault:provider:resend:apiKey" }])
    expect(JSON.stringify(result.replies)).not.toContain("re_secret_value")
  })

  it("refuses an account-level key without writing or replying", async () => {
    const stub = env.CONVERSATION.getByName("control-plane:secret-invalid-key")
    const result = await runInDurableObject(stub, async (_instance, runtime) => {
      const writes: Array<[string, string]> = []
      const replies: Array<Record<string, unknown>> = []
      const invalid = {
        ...secretForm,
        fields: [{ key: "secret:github.token", type: "string", required: true }],
      } as unknown as Form
      await runtime.storage.put("state", { phase: "running", sessionID: "ses_q", turnID: "turn_1", pending: {} })
      const control = controlPlaneFor(runtime, client(replies, invalid), writes)
      let error = ""
      try {
        await control.replyToForm("ses_q", "form-secret", { "secret:github.token": "ghp_value" }, "turn_1")
      } catch (cause) {
        error = cause instanceof Error ? cause.message : "failed"
      }
      return { writes, replies, error }
    })

    expect(result.writes).toEqual([])
    expect(result.replies).toEqual([])
    expect(result.error).toContain("invalid vault key")
  })

  it("refuses a secret answer from Slack", async () => {
    const stub = env.CONVERSATION.getByName("control-plane:secret-slack")
    const result = await runInDurableObject(stub, async (_instance, runtime) => {
      const replies: Array<Record<string, unknown>> = []
      await runtime.storage.put("state", {
        phase: "running", sessionID: "ses_q", turnID: "turn_1", pending: {},
        slack: { channel: "C_CURRENT" },
      })
      const control = controlPlaneFor(runtime, client(replies), [])
      const response = await control.onSlackForm({
        sessionID: "ses_q",
        formID: "form-secret",
        channel: "C_CURRENT",
        field: "secret:provider:resend:apiKey",
        value: "re_secret_value",
      })
      return { status: response.status, body: await response.json(), replies }
    })

    expect(result.status).toBe(409)
    expect(result.body).toEqual({ error: "credential_request_requires_work" })
    expect(result.replies).toEqual([])
  })
})
