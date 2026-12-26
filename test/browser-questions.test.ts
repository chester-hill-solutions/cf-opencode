import { env, runInDurableObject } from "cloudflare:test"
import { expect, it } from "vitest"
import type { ControlPlaneOptions } from "../src/conversation/control-plane"
import type { makeClient } from "../src/opencode"
import { BROWSER_QUESTIONS_HEADER, type BrowserQuestionAccess } from "../src/questions"
import { ConversationStore, type ConversationState } from "../src/state"
import { newTurn } from "../src/turns"

const sessionID = "ses_fixture"
const permission = { id: "per_edit", sessionID, action: "edit", resources: ["one.ts"], save: ["*.ts", "docs/*"] }
const secret = "secret:provider:fixture:key"
const form = { id: "form_name", title: "Name", sessionID, state: { status: "pending" }, fields: [{ key: "name", type: "string" }] }
const credential = { ...form, id: "form_key", title: "Credential", fields: [{ key: secret, type: "string", default: "never-in-view" }] }

async function setup() {
  const key = "tenant:fixture:agent:fixture:work-" + crypto.randomUUID()
  const stub = env.CONVERSATION.getByName(key)
  const turn = { ...newTurn({ state: "running", digest: "fixture", delivery: "queue" }), sessionID }
  const turnID = turn.id
  const state = { sessionID, phase: "running" as const, turnID, turns: [turn], pending: { [permission.id]: sessionID } }
  const replies: unknown[] = []
  const writes: string[] = []
  const live = { ...permission }
  const forms = [form, credential]
  const hooks: { change?: Partial<ConversationState>; reply(input: unknown): Promise<void> } = {
    reply: async (input: unknown) => { replies.push(input) },
  }
  await runInDurableObject(stub, async (instance, runtime) => {
    const options: ControlPlaneOptions = Reflect.get(Reflect.get(instance, "controlPlane"), "options")
    const beforeGet = async () => { if (hooks.change) await options.store.patch(hooks.change) }
    const client = {
      permission: {
        list: async () => [live],
        get: async () => { await beforeGet(); return live },
        reply: (value: unknown) => hooks.reply(value),
      },
      session: { form: {
        list: async () => forms,
        get: async ({ formID }: { formID: string }) => {
          const result = forms.find(row => row.id === formID)
          await beforeGet()
          return result
        },
        reply: (value: unknown) => hooks.reply(value),
      } },
    } as unknown as ReturnType<typeof makeClient>
    options.withClient = options.withWarmClient = task => task(client)
    options.writeSecret = async name => { writes.push(name) }
    options.scheduleObservation = async () => {}
    await new ConversationStore(runtime.storage).patch(state)
  })
  const patch = (change: Partial<ConversationState>) => runInDurableObject(stub, async (_, runtime) => {
    await new ConversationStore(runtime.storage).patch(change)
  })
  const headers = (access: BrowserQuestionAccess) => ({ [BROWSER_QUESTIONS_HEADER]: access, "x-conversation-key": key })
  const path = "https://conversation/questions"
  const list = (access: BrowserQuestionAccess = "manager") => stub.fetch(path, { headers: headers(access) })
  const post = (body: object, access: BrowserQuestionAccess = "manager", id = permission.id) =>
    stub.fetch(path + "/" + id, { headers: headers(access), method: "POST", body: JSON.stringify(body) })
  return { turn, turnID, patch, live, replies, writes, hooks, post, list }
}

it("limits persistent approvals to a manager and the complete live list of save patterns", async () => {
  const { list, post, replies, turnID, live } = await setup()
  const projected = async (access: BrowserQuestionAccess) => (await list(access)).json<{ questions: unknown[] }>()
  const member = await projected("work")
  const shared = { id: permission.id, kind: "permission", action: "edit", prompt: "edit: one.ts", turnID }
  expect(member.questions.at(-1)).toEqual({ ...shared, options: ["once", "reject"] })
  const always = { turnID, decision: "always" }
  expect((await post(always, "work")).status).toBe(409)
  const owner = await projected("manager")
  expect(owner.questions.at(-1)).toEqual({ ...shared, save: permission.save, options: ["once", "always", "reject"] })
  for (const invalid of [[], ["one.ts", ""], ["one.ts", "hidden\u202e"]]) {
    live.save = invalid
    expect((await projected("manager")).questions.at(-1)).toEqual({ ...shared, options: ["once", "reject"] })
    expect((await post(always)).status).toBe(409)
  }
  live.save = permission.save
  expect((await post(always)).status).toBe(204)
  expect(replies).toEqual([{ sessionID, requestID: permission.id, decision: "always" }])
})

it("keeps credential writes and defaults out of ordinary member views and replies", async () => {
  const { list, post, replies, writes, turnID } = await setup()
  const member = await (await list("work")).json<{ questions: unknown[] }>()
  expect(member.questions[1]).toMatchObject({ fields: [], options: [], prompt: expect.stringContaining("owner or admin") })
  expect(await (await list()).text()).not.toContain("never-in-view")
  const answer = { turnID, answer: { [secret]: "synthetic" } }
  expect((await post(answer, "work", credential.id)).status).toBe(403)
  expect(writes).toEqual([])
  expect((await post({ turnID, answer: { name: "Pat" } }, "work", form.id)).status).toBe(204)
  expect((await post(answer, "manager", credential.id)).status).toBe(204)
  expect(writes).toEqual(["provider:fixture:key"])
  expect(replies).toEqual([
    { sessionID, formID: form.id, answer: { name: "Pat" } },
    { sessionID, formID: credential.id, answer: { [secret]: "vault:provider:fixture:key" } },
  ])
})

it("refuses malformed decisions, Slack, stale sessions and stale turns before runtime dispatch", async () => {
  const { turn, turnID, list, post, replies, patch } = await setup()
  const decision = { turnID, decision: "once" }
  for (const invalid of [{ decision: "once" }, { ...decision, answer: {} }, { ...decision, message: "note" },
    { ...decision, browser: "manager" }, { turnID, decision: "reject", message: "x".repeat(501) }]) {
    expect((await post(invalid)).status).toBe(400)
  }
  expect((await post({ ...decision, turnID: "another" })).status).toBe(409)
  await patch({ turns: [{ ...turn, sessionID: "other" }] })
  expect(await (await list()).json()).toEqual({ questions: [] })
  expect((await post(decision)).status).toBe(409)
  await patch({ turns: [turn], transport: "slack" })
  expect((await list()).status).toBe(403)
  expect((await post(decision)).status).toBe(403)
  expect((await post({ turnID, answer: {} }, "manager", form.id)).status).toBe(403)
  expect(replies).toEqual([])
})

it("checks cancellation again after fetching live permission and credential requests", async () => {
  const { turn, turnID, hooks, post, replies, writes, patch } = await setup()
  hooks.change = { turns: [{ ...turn, cancellation: { requested: true, observedStop: false, settled: false } }] }
  expect((await post({ turnID, decision: "once" })).status).toBe(409)
  await patch({ turns: [turn] })
  expect((await post({ turnID, answer: { [secret]: "synthetic" } }, "manager", credential.id)).status).toBe(409)
  expect(replies).toEqual([])
  expect(writes).toEqual([])
})

it("serializes two answers under the real admission lock and never retries a lost acknowledgement", async () => {
  const { turnID, post, replies, hooks } = await setup()
  const deny = { turnID, decision: "reject", message: "  explain first  " }
  const both = await Promise.all([post(deny), post(deny, "work")])
  expect(both.map(r => r.status).sort()).toEqual([204, 409])
  expect(replies).toEqual([{ sessionID, requestID: permission.id, decision: "reject", message: "explain first" }])
  hooks.reply = async value => { replies.push(value); throw new Error("synthetic lost reply") }
  expect((await post({ turnID, answer: { name: "Test" } }, "work", form.id)).status).toBe(503)
  expect(replies).toHaveLength(2)
})
