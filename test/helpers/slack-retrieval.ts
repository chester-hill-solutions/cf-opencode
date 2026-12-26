import { expect } from "vitest"
import { ConversationSlackAdapter, type ConversationSlackAdapterOptions, type SlackEventRequest } from "../../src/conversation/slack-adapter"
import type { SlackHistoryPlugin } from "../../src/conversation/slack-retrieval"
import { embeddedHistory } from "../../src/conversation/session-host"
import type { ScopedTool } from "../../src/conversation/native-check-tools"
import { ConversationStore, type SlackTarget } from "../../src/state"
import type { TurnRecord } from "../../src/turns"
import type { Env } from "../../src/env"

const sessionID = "ses_slack"
const context = { sessionID, messageID: "msg_assistant", id: "call_history" }
const reservation = { reservationID: "original", date: "2026-12-17", dispatched: false }
const baseline = 42

// Synthetic OpenCode 2.6.4 log, independent of the tool arguments.
function invocation(text: string, inboxID: string) {
  const step = { assistantMessageID: context.messageID }
  const tool = { ...step, id: context.id }
  const events: [string, object][] = [
    ["inbox.enqueued", { inboxID, item: { type: "user", delivery: "queue", payload: { text } } }],
    ["execution.started", {}], ["instructions.updated", {}], ["inbox.delivered", { inboxID }],
    ["step.started", step], ["step.first-token", step],
    ["tool.input.started", { ...tool, name: "slack_history" }], ["tool.input.ended", { ...tool, text: "{}" }],
    ["tool.called", { ...tool, executed: false, input: {} }], ["step.streamed", step],
  ]
  return events.map(([type, data], i) => ({
    type: "session." + type, id: "evt_" + i, data: { sessionID, ...data },
    durable: { aggregateID: sessionID, seq: baseline + i + 1, version: type === "instructions.updated" ? 2 : 1 },
  }))
}

export async function historyRuntime(storage: DurableObjectStorage, env: Env, key: string, queued = false) {
  const store = new ConversationStore(storage)
  if (!(await store.get()).turnID) {
    await store.patch({ sessionID, transport: "slack", budgetReservation: reservation, usageCursor: { sessionID, seq: baseline } })
  }
  const runtime = {
    rows: invocation("", ""), prompts: 0, synced: true,
    beforeAck: async () => {},
    async prompt({ text, id }: { text: string; id: string }) {
      runtime.prompts++
      runtime.rows = invocation(text, id)
      await runtime.beforeAck()
    },
  }
  const log = async function* (query: unknown) {
    expect(query).toEqual({ sessionID, after: baseline, follow: false })
    yield* runtime.rows
    if (runtime.synced) yield { type: "log.synced", aggregateID: sessionID, seq: baseline + runtime.rows.length }
  }
  const client = { session: { prompt: runtime.prompt }, experimental: { session: { log } } }
  const use = (fn: (value: typeof client) => Promise<unknown>) => fn(client)
  async function enqueue(text: string, slack: SlackTarget, { turn }: { turn: TurnRecord }) {
    await store.patch({ turns: [turn], queue: [{ id: "q", text, source: "slack", attempts: 0, enqueuedAt: 1, slack, turnID: turn.id }] })
    return { kind: "enqueued" }
  }
  async function connect() {
    let plugin: SlackHistoryPlugin | undefined
    const history = embeddedHistory({ installSlackHistory(value) { plugin = value } }, storage, env)
    const adapter = new ConversationSlackAdapter({
      store, env: () => env, conversationKey: () => key,
      history,
      withClient: use, withWarmClient: use, upgrades: { hasPending: async () => false },
      sessions: { ensure: async (_text: string, _transport: string, slack: SlackTarget) => {
        await store.patch({ slack })
        return sessionID
      }, baseline: async () => undefined },
      admissions: { claim: async () => !queued, enqueue, recordAccepted: async () => store.patch({ phase: "running" }) },
      budget: { acquire: async () => ({ kind: "granted", reservation }),
        markDispatched: (_hold: unknown, _baseline: unknown, turn: TurnRecord) =>
          store.markBudgetReservationDispatched(reservation.reservationID, reservation.date, undefined, { turn }) },
      settings: async () => ({}),
    } as unknown as ConversationSlackAdapterOptions)
    let execute: ScopedTool["execute"] | undefined
    await plugin?.setup({ tool: { transform: async register => register({ add: tool => { execute = tool.execute } }) } })
    if (!execute) throw new Error("No tool installed")
    const run = execute
    return {
      send: (input: SlackEventRequest) => adapter.onEvent(input),
      read: async (input = {}, overrides = {}) => (await run(input, { ...context, ...overrides })).content,
    }
  }
  async function promote() {
    const entry = (await store.get()).queue?.[0]
    if (!entry) throw new Error("No queued turn")
    await store.patch({ slack: entry.slack })
    await store.markBudgetReservationDispatched(reservation.reservationID, reservation.date, undefined, { queueID: entry.id })
    await runtime.prompt({ text: entry.text, id: "msg_original" })
    await store.patch({ phase: "running" })
  }
  return { ...await connect(), connect, store, runtime, promote }
}
