import { describe, expect, it, vi } from "vitest"
import { env, runInDurableObject, SELF } from "cloudflare:test"
import { withQuestionDeadline } from "../src/conversation/permission-dispatch"
import { ConversationControlPlane } from "../src/conversation/control-plane"
import { ConversationDeliveryControls } from "../src/conversation/delivery-controls"
import { newTurn } from "../src/turns"
import { ConversationStore } from "../src/state"
import { projectQuestions } from "../src/questions"
import type { Form } from "../src/slack-forms"
import type { makeClient } from "../src/opencode"
import { defaultConversationKey, defaultTenantAuth } from "./helpers/tenant-api-key"

type Client = ReturnType<typeof makeClient>

const branchField = {
  key: "branch",
  type: "string",
  options: [{ value: "main", label: "main" }, { value: "next", label: "next" }],
}

const form = {
  id: "form-1",
  sessionID: "ses_q",
  title: "Which branch?",
  // The runtime adds the pending state the control plane filters on.
  state: { status: "pending" },
  fields: [branchField],
} as unknown as Form

const freeTextForm: Form = {
  id: "form-2",
  sessionID: "ses_q",
  title: "Anything else?",
  state: { status: "pending" },
  fields: [{ key: "notes", type: "string" }],
} as unknown as Form

const permission = { id: "perm-1", action: "bash", resources: ["rm -rf build"] }

function fakeClient(input: {
  forms?: Form[]
  permissions?: { id: string; action: string; resources: string[] }[]
  fail?: boolean
  calls?: { count: number }
} = {}) {
  return {
    session: {
      form: {
        list: async () => {
          input.calls && input.calls.count++
          if (input.fail) throw new Error("runtime unavailable")
          return (input.forms ?? []).map((candidate) => ({ id: candidate.id }))
        },
        get: async ({ formID }: { formID: string }) => {
          if (input.fail) throw new Error("runtime unavailable")
          const found = (input.forms ?? []).find((candidate) => candidate.id === formID)
          if (!found) throw new Error("missing form")
          return found
        },
      },
    },
    permission: {
      list: async () => {
        if (input.fail) throw new Error("runtime unavailable")
        return input.permissions ?? []
      },
    },
  } as unknown as Client
}

function controlPlane(runtime: DurableObjectState, client: Client, hooks: {
  beforeLock?: () => Promise<void>
  forbidPreparation?: boolean
} = {}) {
  return new ConversationControlPlane({
    storage: runtime.storage,
    store: new ConversationStore(runtime.storage),
    withClient: async <T>(fn: (value: Client) => Promise<T>): Promise<T> => {
      if (hooks.forbidPreparation) throw new Error("A passive read must not prepare the runtime.")
      return fn(client)
    },
    withWarmClient: async <T>(fn: (value: Client) => Promise<T>): Promise<T> => fn(client),
    withAdmissionLock: async <T>(task: () => Promise<T>) => {
      await hooks.beforeLock?.()
      return task()
    },
    hasPendingRuntimeUpgrade: async () => false,
    scheduleObservation: async () => {},
    writeSecret: async () => {},
  })
}

describe("question projection", () => {
  it("describes forms and permissions the same way", () => {
    expect(projectQuestions({
      forms: [form],
      permissions: [permission],
      turnID: "turn_1",
    })).toEqual([
      { id: "form-1", kind: "question", prompt: "Which branch?", options: ["main", "next"], fields: [branchField], turnID: "turn_1" },
      { id: "perm-1", kind: "permission", prompt: "bash: rm -rf build", options: ["once", "always", "reject"], turnID: "turn_1" },
    ])
  })

  it("names fields for a free-text question and keeps the first duplicate", () => {
    const questions = projectQuestions({ forms: [freeTextForm, freeTextForm] })
    expect(questions).toEqual([
      { id: "form-2", kind: "question", prompt: "Anything else?", options: ["notes"], fields: freeTextForm.fields },
    ])
  })

  it("projects typed public fields without hidden fields, URLs or form metadata", () => {
    const review = { key: "review", type: "boolean", required: true, default: false }
    const notes = { key: "notes", type: "string", when: [{ key: "review", op: "eq" as const, value: true }] }
    const external = { key: "login", type: "external", url: "https://example.test/private" }
    const secret = { key: "secret", type: "string", hidden: true, default: "private-value" }
    const withMetadata = { ...form, fields: [review, notes, external, secret], metadata: { private: "private-meta" } }
    const [question] = projectQuestions({ forms: [withMetadata] })
    expect(question).toMatchObject({ fields: [review, notes, { key: "login", type: "external" }] })
    expect(JSON.stringify(question)).not.toMatch(/private|secret|example\.test/)
  })
})

describe("GET /questions", () => {
  it("answers from the live runtime while a turn can be blocked", async () => {
    const stub = env.CONVERSATION.getByName("questions:live")
    const result = await runInDurableObject(stub, async (_instance, runtime) => {
      await runtime.storage.put("state", {
        phase: "running",
        sessionID: "ses_q",
        turnID: "turn_1",
        pending: { "perm-1": "ses_q", "perm-other": "ses_other" },
      })
      const control = controlPlane(runtime, fakeClient({ forms: [form], permissions: [permission] }), { forbidPreparation: true })
      const response = await control.onQuestions()
      return { status: response.status, body: await response.json() }
    })

    expect(result.status).toBe(200)
    expect(result.body).toEqual({
      questions: [
        { id: "form-1", kind: "question", prompt: "Which branch?", options: ["main", "next"], fields: [branchField], turnID: "turn_1" },
        { id: "perm-1", kind: "permission", prompt: "bash: rm -rf build", options: ["once", "always", "reject"], turnID: "turn_1" },
      ],
    })
  })

  it("does not touch the runtime when no turn can be blocked", async () => {
    const stub = env.CONVERSATION.getByName("questions:idle")
    const calls = { count: 0 }
    const result = await runInDurableObject(stub, async (_instance, runtime) => {
      await runtime.storage.put("state", { phase: "idle", sessionID: "ses_q", pending: {} })
      const control = controlPlane(runtime, fakeClient({ forms: [form], calls }))
      const response = await control.onQuestions()
      return { status: response.status, body: await response.json() }
    })

    expect(result).toEqual({ status: 200, body: { questions: [] } })
    expect(calls.count).toBe(0)
  })

  it("reports unreadable runtime state as 503, never an empty list", async () => {
    const stub = env.CONVERSATION.getByName("questions:down")
    const result = await runInDurableObject(stub, async (_instance, runtime) => {
      await runtime.storage.put("state", { phase: "running", sessionID: "ses_q", pending: {} })
      const control = controlPlane(runtime, fakeClient({ fail: true }))
      const response = await control.onQuestions()
      return { status: response.status, body: await response.json() }
    })

    expect(result.status).toBe(503)
    expect(result.body).toEqual({ error: "questions_unavailable" })
  })

  it("serves the public route without a session", async () => {
    const response = await SELF.fetch(`https://harness.test/api/conversations/${encodeURIComponent(defaultConversationKey("questions:none"))}/questions`, {
      headers: await defaultTenantAuth(env),
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ questions: [] })
  })
})

describe("POST /questions/:id", () => {
  const get = async ({ requestID, sessionID }: { requestID: string; sessionID: string }) => ({ id: requestID, sessionID, action: "shell" })
  function clientWith(calls: { replies: number; forms: number }, formResult: () => Promise<Form | never>, replyError?: Error): Client {
    return {
      permission: {
        get,
        reply: async () => { calls.replies++ },
        list: async () => [],
      },
      session: {
        form: {
          list: async () => [],
          get: formResult,
          reply: async () => {
            calls.forms++
            if (replyError) throw replyError
          },
          cancel: async () => {},
        },
      },
    } as unknown as Client
  }

  it("answers a permission once and reports the second answer as not pending", async () => {
    const stub = env.CONVERSATION.getByName("questions:answer-permission")
    const result = await runInDurableObject(stub, async (_instance, runtime) => {
      const calls = { replies: 0, forms: 0 }
      await runtime.storage.put("state", {
        phase: "running", sessionID: "ses_q", turnID: "turn_1",
        pending: { "perm-1": "ses_q", "perm-other": "ses_other" },
      })
      const control = controlPlane(runtime, clientWith(calls, async () => { throw new Error("not a form") }))
      const first = await control.answerQuestion("perm-1", { decision: "once", turnID: "turn_1" })
      const second = await control.answerQuestion("perm-1", { decision: "once" })
      const foreign = await control.answerQuestion("perm-other", { decision: "once" })
      const invalid = await control.answerQuestion("perm-1", {})
      return {
        first: first.status,
        second: { status: second.status, body: await second.json() },
        foreign: { status: foreign.status, body: await foreign.json() },
        invalid: invalid.status,
        replies: calls.replies,
      }
    })

    expect(result.first).toBe(204)
    expect(result.second).toEqual({ status: 409, body: { error: "not_pending" } })
    expect(result.foreign).toEqual({ status: 409, body: { error: "foreign_turn" } })
    expect(result.invalid).toBe(400)
    // The foreign request never reached the runtime.
    expect(result.replies).toBe(1)
  })

  it("keeps a stopped request fenced across ambiguous interrupt, eviction and same-session reuse", async () => {
    const stub = () => env.CONVERSATION.getByName("questions:cancelled")
    const sessionID = "ses_cancel"
    const replies: string[] = []
    const client = { permission: {
      get: async ({ requestID }: { requestID: string }) => ({ id: requestID, sessionID, action: "shell" }),
      reply: async ({ requestID }: { requestID: string }) => { replies.push(requestID) },
    } } as unknown as Client
    await runInDurableObject(stub(), async (_instance, runtime) => {
      const store = new ConversationStore(runtime.storage)
      const turn = newTurn({ state: "running", delivery: "queue", digest: "fixture" })
      await store.patch({ sessionID, phase: "running", turnID: turn.id, turns: [turn], pending: { old: sessionID } })
      const delivery = new ConversationDeliveryControls({
        storage: runtime.storage, store, withLock: task => task(), unavailable: async () => false,
        runtimeAvailable: () => true, admitting: () => false, queueLimit: 1,
        interrupt: async () => { throw new Error("lost interrupt acknowledgement") },
        schedule: async () => {}, cancelAdmission: async () => {}, event: async () => {}, steer: async () => {},
      })
      expect(await delivery.cancel(turn.id)).toMatchObject({ ok: false, status: 502 })
      // The first click comes only on the next turn, after pruning and eviction.
      await store.syncPermissions(sessionID, ["old", "duringStop"])
      await store.syncPermissions(sessionID, [])
    })
    await expect(runInDurableObject(stub(), (_instance, runtime) => runtime.abort())).rejects.toThrow(/called abort/)
    await runInDurableObject(stub(), async (_instance, runtime) => {
      const next = newTurn({ state: "running", delivery: "queue", digest: "next" })
      const store = new ConversationStore(runtime.storage)
      await store.patch({ turnID: next.id, turns: [next] })
      await store.syncPermissions(sessionID, ["old", "duringStop", "fresh"])
      const control = controlPlane(runtime, client)
      expect((await control.onPermission({ sessionID, requestID: "old", decision: "always" })).status).toBe(409)
      expect((await control.onPermission({ sessionID, requestID: "duringStop", decision: "once" })).status).toBe(409)
      expect((await control.onPermission({ sessionID, requestID: "fresh", decision: "once" })).status).toBe(200)
    })
    expect(replies).toEqual(["fresh"])
  })

  it.each([
    { runStartedAt: 20, reservationID: "original" },
    { runStartedAt: 10, reservationID: "next" },
  ])("limits a legacy stop to its run and reservation: $runStartedAt/$reservationID", async ({ runStartedAt, reservationID }) => {
    const stub = env.CONVERSATION.getByName("questions:legacy-stop-" + reservationID)
    await runInDurableObject(stub, async (_instance, runtime) => {
      const sessionID = "ses_legacy"
      const store = new ConversationStore(runtime.storage)
      await store.patch({ phase: "running", sessionID, runStartedAt: 10,
        budgetReservation: { reservationID: "original", dispatched: true } })
      await runtime.storage.put("interruptIntent", {
        sessionID, runStartedAt: 10, reservationID: "original", requestedAt: 12, status: "acknowledged",
      })
      await store.syncPermissions(sessionID, ["old"])
      const next = newTurn({ state: "running", delivery: "queue", digest: "next" })
      await store.patch({ turnID: next.id, turns: [next], runStartedAt, budgetReservation: { reservationID, dispatched: true } })
      await store.syncPermissions(sessionID, ["old", "fresh"])
      const replies: string[] = []
      const control = controlPlane(runtime, { permission: {
        get: async ({ requestID }: { requestID: string }) => ({ id: requestID, sessionID, action: "shell" }),
        reply: async ({ requestID }: { requestID: string }) => { replies.push(requestID) },
      } } as unknown as Client)
      expect((await control.answerQuestion("old", { turnID: next.id, decision: "once" })).status).toBe(409)
      expect((await control.answerQuestion("fresh", { turnID: next.id, decision: "once" })).status).toBe(204)
      expect(replies).toEqual(["fresh"])
    })
  })

  it("checks the live decision before retry after an acknowledgement was lost and the owner restarted", async () => {
    const key = "questions:lost-answer"
    const sessionID = "ses_retry"
    const requestID = "perm-retry"
    const stub = () => env.CONVERSATION.getByName(key)
    let replies = 0
    let readable = true
    let stillListed = true
    const client = { permission: {
      async get() {
        if (!readable) throw new Error("Synthetic disconnect")
        if (replies && !stillListed) throw Object.assign(new Error("Already answered"), { _tag: "PermissionNotFoundError", requestID })
        return { id: requestID, sessionID, action: "shell" }
      },
      async reply() {
        replies++
        throw new Error("Receipt lost after runtime applied the decision")
      },
    } } as unknown as Client
    const answer = () => runInDurableObject(stub(), async (_instance, runtime) => {
      const control = controlPlane(runtime, client)
      const response = await control.answerQuestion(requestID, { decision: "once", turnID: "turn_1" })
      const pending = await new ConversationStore(runtime.storage).peekPermission(requestID)
      return { status: response.status, pending }
    })
    await runInDurableObject(stub(), (_instance, runtime) => new ConversationStore(runtime.storage).patch({
      phase: "running", sessionID, turnID: "turn_1", pending: { [requestID]: sessionID },
    }))
    expect(await answer()).toEqual({ status: 503, pending: sessionID })
    await expect(runInDurableObject(stub(), (_instance, runtime) => runtime.abort())).rejects.toThrow(/called abort/)
    // Neither stop-time synchronization nor a live GET after restart can
    // turn an unresolved dispatch into a known refusal or a safe retry.
    await runInDurableObject(stub(), async (_instance, runtime) => {
      await runtime.storage.put("interruptIntent", {
        sessionID, turnID: "turn_1", runStartedAt: null, reservationID: null, requestedAt: 12, status: "ambiguous",
      })
      await new ConversationStore(runtime.storage).syncPermissions(sessionID, [requestID])
      const control = controlPlane(runtime, client)
      const response = await control.onPermission({ requestID, sessionID, decision: "always" })
      expect(response.status).toBe(503)
      expect(await response.json()).toEqual({ error: "permission_dispatch_unknown" })
      expect(replies).toBe(1)
    })
    stillListed = false
    readable = false
    expect(await answer()).toEqual({ status: 503, pending: sessionID })
    readable = true
    expect(await answer()).toEqual({ status: 409, pending: undefined })
    expect(await answer()).toEqual({ status: 409, pending: undefined })
    expect(replies).toBe(1)
  })

  it("refuses permanent approval when the scoped permission cannot be proved", async () => {
    const stub = env.CONVERSATION.getByName("questions:unverifiable")
    await runInDurableObject(stub, async (_instance, runtime) => {
      let replies = 0
      const sessionID = "ses_safe"
      const requestID = "perm-safe"
      const store = new ConversationStore(runtime.storage)
      await store.patch({ phase: "running", sessionID, pending: { [requestID]: sessionID } })
      const live = { id: requestID, sessionID, action: "repository_inspection" }
      const client = { permission: { get: async () => live, reply: async () => { replies++ } } } as unknown as Client
      const control = controlPlane(runtime, client)
      const answer = () => control.answerQuestion(requestID, { decision: "always" })
      expect((await answer()).status).toBe(409)
      live.sessionID = "ses_wrong"
      live.action = "shell"
      expect((await answer()).status).toBe(503)
      await store.clearPermission(requestID, live.sessionID)
      expect(await store.peekPermission(requestID)).toBe(sessionID)
      expect(replies).toBe(0)
    })
  })

  it("denies a permission with feedback so the runtime continues the turn", async () => {
    const stub = env.CONVERSATION.getByName("questions:deny-feedback")
    const result = await runInDurableObject(stub, async (_instance, runtime) => {
      const replies: Array<Record<string, unknown>> = []
      const client = {
        permission: {
          get,
          reply: async (input: Record<string, unknown>) => { replies.push(input) },
          list: async () => [],
        },
        session: {
          form: {
            list: async () => [], get: async () => { throw new Error("not a form") },
            reply: async () => {}, cancel: async () => {},
          },
        },
      } as unknown as Client
      await runtime.storage.put("state", {
        phase: "running", sessionID: "ses_q", turnID: "turn_1",
        pending: { "perm-1": "ses_q", "perm-2": "ses_q", "perm-3": "ses_q" },
      })
      const control = controlPlane(runtime, client)
      const plain = await control.answerQuestion("perm-1", { decision: "reject", turnID: "turn_1" })
      const custom = await control.answerQuestion("perm-2", { decision: "reject", message: "Use rg instead of find." })
      const long = await control.answerQuestion("perm-3", { decision: "reject", message: "x".repeat(600) })
      return {
        statuses: [plain.status, custom.status, long.status],
        replies,
        pending: (await new ConversationStore(runtime.storage).get()).pending,
      }
    })

    expect(result.statuses).toEqual([204, 204, 204])
    // A bare reject still carries feedback: the runtime turns it into a denied
    // tool result the agent reads, instead of ending the step.
    expect(result.replies[0]).toMatchObject({
      sessionID: "ses_q", requestID: "perm-1", decision: "reject",
      message: expect.stringContaining("declined this tool call"),
    })
    expect(result.replies[1]).toMatchObject({ requestID: "perm-2", message: "Use rg instead of find." })
    expect(String(result.replies[2]?.message)).toHaveLength(500)
    expect(result.pending).toEqual({})
  })

  it("fences a rejected permission decision after a lost acknowledgement across restart", async () => {
    const key = "questions:reject-lost-ack"
    const sessionID = "ses_reject_retry"
    const requestID = "perm-reject-retry"
    const stub = () => env.CONVERSATION.getByName(key)
    let replies = 0
    const client = { permission: {
      get: async ({ requestID: id }: { requestID: string }) => ({ id, sessionID, action: "shell" }),
      reply: async () => { replies++; throw new Error("Receipt lost after runtime applied the rejection") },
    } } as unknown as Client
    const answer = () => runInDurableObject(stub(), async (_instance, runtime) => {
      const control = controlPlane(runtime, client)
      const response = await control.answerQuestion(requestID, { decision: "reject", message: "Use rg instead." })
      return {
        status: response.status, body: await response.json(),
        pending: await new ConversationStore(runtime.storage).peekPermission(requestID),
      }
    })
    await runInDurableObject(stub(), (_instance, runtime) => new ConversationStore(runtime.storage).patch({
      phase: "running", sessionID, turnID: "turn_1", pending: { [requestID]: sessionID },
    }))
    expect(await answer()).toEqual({ status: 503, body: { error: "permission_dispatch_unknown" }, pending: sessionID })
    await expect(runInDurableObject(stub(), (_instance, runtime) => runtime.abort())).rejects.toThrow(/called abort/)
    expect(await answer()).toEqual({ status: 503, body: { error: "permission_dispatch_unknown" }, pending: sessionID })
    expect(replies).toBe(1)
  })

  it("allows a non-effectful rejection to clear pending after a stop fence while once stays blocked", async () => {
    const stub = env.CONVERSATION.getByName("questions:reject-stopped")
    await runInDurableObject(stub, async (_instance, runtime) => {
      const sessionID = "ses_reject_stop"
      const requestID = "perm-reject-stop"
      const allowedID = "perm-once-stop"
      const turn = newTurn({ state: "running", delivery: "queue", digest: "reject-stopped" })
      const store = new ConversationStore(runtime.storage)
      await store.patch({
        phase: "running", sessionID, turnID: turn.id, turns: [turn], runStartedAt: 100,
        budgetReservation: { reservationID: "hold-stop", date: "2026-12-19", dispatched: true },
        pending: { [requestID]: sessionID, [allowedID]: sessionID },
      })
      const delivery = new ConversationDeliveryControls({
        storage: runtime.storage, store, withLock: task => task(), unavailable: async () => false,
        runtimeAvailable: () => true, admitting: () => false, queueLimit: 1,
        steer: async () => {}, interrupt: async () => {}, schedule: async () => {}, cancelAdmission: async () => {}, event: async () => {},
      })
      expect(await delivery.stop()).toMatchObject({ ok: true, delivery: "interrupt", stopRequested: true })
      const replies: string[] = []
      const control = controlPlane(runtime, { permission: {
        get: async ({ requestID: id }: { requestID: string }) => ({ id, sessionID, action: "shell" }),
        reply: async ({ requestID: id }: { requestID: string }) => { replies.push(id) },
      } } as unknown as Client)
      const rejected = await control.answerQuestion(requestID, { decision: "reject", message: "No.", turnID: turn.id })
      expect(rejected.status).toBe(204)
      expect(replies).toEqual([requestID])
      expect((await store.get()).pending).toEqual({ [allowedID]: sessionID })
      const allowed = await control.answerQuestion(allowedID, { decision: "once", turnID: turn.id })
      expect(allowed.status).toBe(409)
      expect(await allowed.json()).toEqual({ error: "not_pending" })
      expect(replies).toEqual([requestID])
    })
  })

  it("keeps a rejected permission after a stop fence durably unknown after a lost acknowledgement", async () => {
    const stub = () => env.CONVERSATION.getByName("questions:reject-stopped-lost-ack")
    const sessionID = "ses_reject_stopped_lost"
    const requestID = "perm-reject-stopped-lost"
    let replies = 0
    const client = { permission: {
      get: async ({ requestID: id }: { requestID: string }) => ({ id, sessionID, action: "shell" }),
      reply: async () => { replies++; throw new Error("Receipt lost after stop-fenced rejection") },
    } } as unknown as Client
    await runInDurableObject(stub(), async (_instance, runtime) => {
      const turn = newTurn({ state: "running", delivery: "queue", digest: "reject-stopped-lost" })
      const store = new ConversationStore(runtime.storage)
      await store.patch({
        phase: "running", sessionID, turnID: turn.id, turns: [turn], runStartedAt: 100,
        budgetReservation: { reservationID: "hold-stop-lost", date: "2026-12-19", dispatched: true },
        pending: { [requestID]: sessionID },
      })
      const delivery = new ConversationDeliveryControls({
        storage: runtime.storage, store, withLock: task => task(), unavailable: async () => false,
        runtimeAvailable: () => true, admitting: () => false, queueLimit: 1,
        steer: async () => {}, interrupt: async () => {}, schedule: async () => {}, cancelAdmission: async () => {}, event: async () => {},
      })
      expect(await delivery.stop()).toMatchObject({ ok: true, delivery: "interrupt", stopRequested: true })
    })
    await expect(runInDurableObject(stub(), (_instance, runtime) => runtime.abort())).rejects.toThrow(/called abort/)
    const answer = () => runInDurableObject(stub(), async (_instance, runtime) => {
      const control = controlPlane(runtime, client)
      const response = await control.answerQuestion(requestID, { decision: "reject", message: "Use rg instead." })
      return {
        status: response.status, body: await response.json(),
        pending: await new ConversationStore(runtime.storage).peekPermission(requestID),
      }
    })
    expect(await answer()).toEqual({ status: 503, body: { error: "permission_dispatch_unknown" }, pending: sessionID })
    await expect(runInDurableObject(stub(), (_instance, runtime) => runtime.abort())).rejects.toThrow(/called abort/)
    expect(await answer()).toEqual({ status: 503, body: { error: "permission_dispatch_unknown" }, pending: sessionID })
    expect(replies).toBe(1)
  })

  it("rejects an oversized denial note at the public route", async () => {
    const response = await SELF.fetch(`https://harness.test/api/conversations/${encodeURIComponent(defaultConversationKey("questions:oversized"))}/permissions/perm-1`, {
      method: "POST",
      headers: { ...await defaultTenantAuth(env), "content-type": "application/json" },
      body: JSON.stringify({ decision: "reject", message: "x".repeat(501) }),
    })
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: "message must be at most 500 characters" })
  })

  it("answers a form question and reports a resolved form as not pending", async () => {
    const stub = env.CONVERSATION.getByName("questions:answer-form")
    const result = await runInDurableObject(stub, async (_instance, runtime) => {
      const calls = { replies: 0, forms: 0 }
      await runtime.storage.put("state", { phase: "running", sessionID: "ses_q", turnID: "turn_1", pending: {} })
      let pending = true
      const client = clientWith(calls, async () => {
        if (!pending) throw Object.assign(new Error("This question is closed."), {
          _tag: "FormAlreadySettledError", id: form.id,
        })
        return form
      })
      const control = controlPlane(runtime, client)
      const first = await control.answerQuestion("form-1", { answer: { branch: "main" } })
      pending = false
      const second = await control.answerQuestion("form-1", { answer: { branch: "main" } })
      return {
        first: first.status,
        second: { status: second.status, body: await second.json() },
        forms: calls.forms,
      }
    })

    expect(result.first).toBe(204)
    expect(result.second).toEqual({ status: 409, body: { error: "not_pending" } })
    expect(result.forms).toBe(1)
  })

  it("reports a rejected form value as a correctable answer error", async () => {
    const stub = env.CONVERSATION.getByName("questions:invalid-form")
    const result = await runInDurableObject(stub, async (_instance, runtime) => {
      await runtime.storage.put("state", { phase: "running", sessionID: "ses_q", turnID: "turn_1" })
      const error = Object.assign(new Error("Unknown option"), { _tag: "FormInvalidAnswerError", id: form.id })
      const control = controlPlane(runtime, clientWith({ replies: 0, forms: 0 }, async () => form, error))
      const response = await control.answerQuestion(form.id, { answer: { branch: "invalid" }, turnID: "turn_1" })
      return { status: response.status, body: await response.json() }
    })
    expect(result).toEqual({ status: 400, body: { error: "invalid_answer" } })
  })

  it.each([
    ["permission", "perm-1", { decision: "once", turnID: "turn_1" }],
    ["form", "form-1", { answer: { branch: "main" }, turnID: "turn_1" }],
  ])("fences a stale %s answer against a new turn in the same session", async (kind, requestID, answer) => {
    const stub = env.CONVERSATION.getByName(`questions:fence-${kind}`)
    const result = await runInDurableObject(stub, async (_instance, runtime) => {
      const store = new ConversationStore(runtime.storage)
      await store.patch({ phase: "running", sessionID: "ses_q", turnID: "turn_1", pending: { "perm-1": "ses_q" } })
      const calls = { replies: 0, forms: 0 }
      const control = controlPlane(runtime, clientWith(calls, async () => form), {
        beforeLock: async () => { await store.patch({ turnID: "turn_2" }) },
      })
      const response = await control.answerQuestion(requestID, answer)
      return { status: response.status, body: await response.json(), calls }
    })
    expect(result).toEqual({
      status: 409, body: { error: "foreign_turn" }, calls: { replies: 0, forms: 0 },
    })
  })

  it("requires a token on the public answer route", async () => {
    const response = await SELF.fetch(`https://harness.test/api/conversations/${encodeURIComponent(defaultConversationKey("questions:none"))}/questions/perm-1`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision: "once" }),
    })
    expect(response.status).toBe(401)
  })

  it("reports a conversation with no session as stale", async () => {
    const response = await SELF.fetch(`https://harness.test/api/conversations/${encodeURIComponent(defaultConversationKey("questions:stale"))}/questions/perm-1`, {
      method: "POST",
      headers: { ...await defaultTenantAuth(env), "content-type": "application/json" },
      body: JSON.stringify({ decision: "once" }),
    })
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: "stale" })
  })
})

it("releases completed question timers and keeps a ten-second deadline on live calls", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  try {
    expect(await withQuestionDeadline(async () => "done")).toBe("done")
    expect(vi.getTimerCount()).toBe(0)
    await expect(withQuestionDeadline(async () => { throw Error("failed") })).rejects.toThrow("failed")
    expect(vi.getTimerCount()).toBe(0)

    const expired = vi.fn()
    const pending = withQuestionDeadline(signal => new Promise<string>(resolve => {
      signal.addEventListener("abort", () => {
        expired()
        resolve(signal.reason.name)
      }, { once: true })
    }))
    await vi.advanceTimersByTimeAsync(9_999)
    expect(expired).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(await pending).toBe("TimeoutError")
    expect(expired).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})
