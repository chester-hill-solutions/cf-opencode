import { isFormAlreadySettledError, isFormInvalidAnswerError, isFormNotFoundError } from "@opencode/client"
import { Database } from "bun:sqlite"
import { test } from "bun:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import type { DurableLogEvent } from "../../../src/durable-event-contract.ts"
import { answeredHistory, boot, history, model, until, type Runtime } from "./restart-fixture.ts"

const choice = { q0: "Blue" }

function single(rows: DurableLogEvent[], type: string) {
  const matches = rows.filter(row => row.type === type)
  assert.equal(matches.length, 1, type)
  const [event] = matches
  assert(event)
  return event
}

function dispatch(rows: DurableLogEvent[], inboxID: string, messageID: string, callID: string) {
  const enqueue = single(rows, "session.inbox.enqueued")
  const start = single(rows, "session.execution.started")
  const delivery = single(rows, "session.inbox.delivered")
  const step = single(rows, "session.step.started")
  const input = single(rows, "session.tool.input.started")
  const call = single(rows, "session.tool.called")
  assert(enqueue.seq < start.seq && start.seq < delivery.seq && delivery.seq < step.seq)
  assert(step.seq < input.seq && input.seq < call.seq)
  assert.equal(enqueue.data.inboxID, inboxID)
  assert.equal(delivery.data.inboxID, inboxID)
  assert.equal(step.data.assistantMessageID, messageID)
  assert.equal(input.data.name, "question")
  for (const event of [input, call]) {
    assert.equal(event.data.id, callID)
    assert.equal(event.data.assistantMessageID, messageID)
  }
  assert(!rows.some(row => ["session.tool.success", "session.tool.failed", "session.step.ended"].includes(row.type)))
}

async function ask(server: Runtime, inboxID: string) {
  const { client, location, options } = server
  const { id: sessionID } = await client.session.create({ location, title: inboxID, model }, options())
  const ack = await client.session.prompt({ sessionID, id: inboxID, text: "G1C_FORM", delivery: "queue" }, options())
  assert(ack.sessionID === sessionID && ack.id === inboxID)
  const form = await until("live question", async () => (await client.session.form.list({ sessionID }, options()))[0])
  assert.equal(form.sessionID, sessionID)
  assert.equal(form.fields[0].key, "q0")
  assert.equal(form.metadata?.kind, "question")
  const tool = form.metadata?.tool
  assert(tool && typeof tool === "object" && "messageID" in tool && "id" in tool)
  assert(typeof tool.messageID === "string" && tool.messageID.length > 0)
  assert(tool.id === "g1c-question-1")
  const rows = await until("question dispatch", async () => {
    const events = await history(server, sessionID)
    return events.at(-1)?.type === "session.step.streamed" ? events : undefined
  })
  dispatch(rows, inboxID, tool.messageID, tool.id)
  return { form, rows, inboxID, messageID: tool.messageID, callID: tool.id }
}

type Question = Awaited<ReturnType<typeof ask>>

async function unchanged(server: Runtime, question: Question) {
  const { form: { sessionID }, rows, inboxID, messageID } = question
  assert(isDeepStrictEqual(await history(server, sessionID), rows), "Question history changed")
  const messages = await server.client.session.context({ sessionID }, server.options())
  assert.equal(messages.length, 2)
  const [user, assistant] = messages
  assert(user?.type === "user" && user.id === inboxID)
  assert(assistant?.type === "assistant" && assistant.id === messageID)
  assert(!assistant.content.some(part => part.type === "text" && part.text.length > 0))
  assert(!assistant.content.some(part => part.type === "tool" && part.state.status === "completed"))
}

async function pending(server: Runtime, question: Question) {
  const { client, options } = server
  const { sessionID, id: formID } = question.form
  assert(isDeepStrictEqual(await client.session.form.list({ sessionID }, options()), [question.form]), "Pending form changed")
  const detail = await client.session.form.get({ sessionID, formID }, options())
  assert(detail.id === formID && detail.sessionID === sessionID && detail.state.status === "pending")
  assert.equal((await client.permission.list({ sessionID }, options())).length, 0)
  await unchanged(server, question)
}

async function reply(server: Runtime, target: { sessionID: string; id: string }, status: 204 | 400 | 404 | 409, answer: object = choice) {
  const { sessionID, id: formID } = target
  const path = "/api/session/" + encodeURIComponent(sessionID) + "/form/" + encodeURIComponent(formID) + "/reply"
  const response = await fetch(server.baseUrl + path, {
    ...server.options(), method: "POST", redirect: "error",
    headers: { ...server.headers, "content-type": "application/json" }, body: JSON.stringify({ answer }),
  })
  assert.equal(response.status, status)
  if (status === 204) return
  const error: unknown = await response.json()
  if (status === 400) assert(isFormInvalidAnswerError(error) && error.id === formID)
  if (status === 404) assert(isFormNotFoundError(error) && error.id === formID)
  if (status === 409) assert(isFormAlreadySettledError(error) && error.id === formID)
}

async function answerOnce(server: Runtime, question: Question) {
  const { sessionID, id: formID } = question.form
  await reply(server, question.form, 204)
  await reply(server, question.form, 409)
  const rows = await answeredHistory(server, sessionID)
  assert(isDeepStrictEqual(rows.slice(0, question.rows.length), question.rows), "Dispatch prefix changed")
  single(rows, "session.inbox.enqueued")
  single(rows, "session.inbox.delivered")
  single(rows, "session.execution.started")
  single(rows, "session.tool.called")
  const success = single(rows, "session.tool.success")
  assert.equal(success.data.id, question.callID)
  assert.equal(success.data.assistantMessageID, question.messageID)
  assert(!rows.some(row => row.type === "session.tool.failed"))
  const detail = await server.client.session.form.get({ sessionID, formID }, server.options())
  assert(detail.state.status === "answered")
  assert.deepEqual(detail.state.answer, choice)
  const context = await server.client.session.context({ sessionID }, server.options())
  const answers = context.filter(message => message.type === "assistant").flatMap(message => message.content)
    .filter(part => part.type === "text" && part.text === "synthetic question answered")
  assert.equal(answers.length, 1)
}

type Wait = { id: string; session_id: string; kind: string; state: string; payload: string; time_created: number }

// Read only between boots and after shutdown. Form tool identity lives in the payload.
function journal(root: string) {
  const db = new Database(join(root, "home", "data", "opencode", "opencode.db"), { readonly: true, create: false })
  try {
    return db.query<Wait, []>("SELECT id, session_id, kind, state, payload, time_created FROM interaction_wait LIMIT 3").all()
  } finally {
    db.close()
  }
}

function recorded(rows: Wait[], question: Question, state: string) {
  const entry = rows.find(row => row.id === question.form.id)
  assert(entry && entry.kind === "form" && entry.state === state && entry.session_id === question.form.sessionID)
  assert(Number.isSafeInteger(entry.time_created) && entry.time_created > 0)
  assert(isDeepStrictEqual(JSON.parse(entry.payload), question.form), "Stored form identity changed")
  return entry
}

test("an interrupted question preserves its dispatch while only the live owner answers its own form", async () => {
  const root = await mkdtemp(join(tmpdir(), "g1c-form-restart-"))
  const deadline = AbortSignal.timeout(70_000)
  try {
    await mkdir(join(root, "workspace"), { mode: 0o700 })
    const original = await boot(root, deadline, "SIGKILL", async server => {
      const question = await ask(server, "msg_fixture439original")
      await pending(server, question)
      await reply(server, question.form, 400, { unknown: "Orange" })
      await pending(server, question)
      return question
    })
    const initial = journal(root)
    assert.equal(initial.length, 1)
    const first = recorded(initial, original, "pending")

    const successor = await boot(root, deadline, "SIGTERM", async server => {
      await unchanged(server, original)
      const next = await ask(server, "msg_fixture439neighbor")
      assert(next.form.id !== first.id && next.form.sessionID !== first.session_id && next.messageID !== original.messageID)
      await pending(server, next)
      // Exercise both wrong owners without constraining future recovery of the original form.
      await reply(server, { sessionID: first.session_id, id: next.form.id }, 404)
      await reply(server, { sessionID: next.form.sessionID, id: first.id }, 404)
      await pending(server, next)
      await answerOnce(server, next)
      await unchanged(server, original)
      return next
    })
    const final = journal(root)
    assert.equal(final.length, 2)
    const interrupted = recorded(final, original, "interrupted")
    assert(isDeepStrictEqual(interrupted, { ...first, state: "interrupted" }), "Interrupted wait changed identity")
    recorded(final, successor, "answered")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 90_000)
