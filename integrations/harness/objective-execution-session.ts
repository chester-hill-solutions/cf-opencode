import { z } from "zod"
import { digest } from "./objective-git"
import type { Slot } from "./objective-spec"
import { startRuntime } from "./objective-execution-runtime"
import { localProvider } from "./objective-execution-provider"

const row = z.object({
  id: z.string(), type: z.string(), durable: z.object({ aggregateID: z.string() }),
  data: z.object({
    sessionID: z.string(), id: z.string().optional(), name: z.string().optional(), inboxID: z.string().optional(),
    input: z.object({ path: z.string() }).optional(),
  }),
})

type Event = z.infer<typeof row>
type Runtime = Awaited<ReturnType<typeof startRuntime>>
type Provider = ReturnType<typeof localProvider>
interface Run {
  slot: Slot
  turnID: string
  text: string
  home: string
  root: string
  signal: AbortSignal
  onPrompt: (prompt: string) => void
}

async function persisted(client: Runtime["client"], sessionID: string) {
  const events: Event[] = []
  for await (const entry of await client.experimental.session.log({ sessionID, after: 0, follow: false })) {
    if (entry.type === "log.synced") break
    const event = row.parse(entry)
    if (events.length >= 128 || event.durable.aggregateID !== sessionID || event.data.sessionID !== sessionID) {
      throw new Error("Unexpected persisted session history")
    }
    events.push(event)
  }
  return events
}

function verifyPath(args: Event["data"] | undefined, id: string, slot: Slot) {
  if (args?.id !== id || args.input?.path !== slot + ".json") throw new Error("Wrong tool target")
}

function verifyCalls(events: Event[], slot: Slot) {
  const started = events.filter(event => event.type === "session.tool.input.started")
  const called = events.filter(event => event.type === "session.tool.called")
  const ok = events.filter(event => event.type === "session.tool.success")
  if ([started, called, ok].some(rows => rows.length !== 2)) throw new Error("Unexpected tool count")
  for (const [index, name] of ["read", "edit"].entries()) {
    const args = called[index]?.data
    const id = name + "_" + slot
    if (started[index]?.data.name !== name) throw new Error("Wrong tool")
    verifyPath(args, id, slot)
    if (ok[index]?.data.id !== id) throw new Error("Unconfirmed tool")
  }
  return "edit_" + slot
}

function verifyInbox(events: Event[], messageID: string) {
  const inbox = events.filter(event => event.type === "session.inbox.enqueued" || event.type === "session.inbox.delivered")
  if (inbox.length !== 2 || inbox[0]?.type !== "session.inbox.enqueued" || inbox[1]?.type !== "session.inbox.delivered" ||
    inbox.some(event => event.data.inboxID !== messageID)) throw new Error("Unexpected prompt history")
}

export function verifyExecutionHistory(events: Event[], slot: Slot, messageID: string) {
  verifyInbox(events, messageID)
  const execution = events.filter(event => event.type.startsWith("session.execution."))
  if (execution.length !== 2 || execution[0]?.type !== "session.execution.started" ||
    execution[1]?.type !== "session.execution.succeeded") throw new Error("Unconfirmed execution")
  return verifyCalls(events, slot)
}

async function interrupt(runtime: Runtime, provider: Provider, sessionID: string) {
  const disconnect = new AbortController()
  const waiting = runtime.client.session.wait({ sessionID }, { signal: disconnect.signal }).then(
    () => "completed", () => disconnect.signal.aborted ? "interrupted" : "failed")
  await Promise.race([provider.edited, waiting])
  provider.count()
  const interruptedMs = performance.now()
  disconnect.abort()
  if (await waiting !== "interrupted") throw new Error("Missing in-flight disconnect")
  const client = runtime.reconnect()
  const session = await client.session.get({ sessionID })
  if (session.id !== sessionID) throw new Error("Reconnect returned a different session")
  const resumedMs = performance.now()
  provider.finish()
  await client.session.wait({ sessionID })
  return { interruptedMs, resumedMs }
}

async function dispatch(input: Run, provider: Provider, runtime: Runtime) {
  const { root, turnID, text, slot } = input
  const { client } = runtime
  const { id: sessionID } = await client.session.create({ location: { directory: root }, title: "Local " + slot })
  await client.session.switchModel({ sessionID, model: { providerID: "local", id: "fixture" } })
  const messageID = "msg_" + turnID
  const ack = await client.session.prompt({ sessionID, text, id: messageID, delivery: "queue" })
  if (ack.id !== messageID || ack.sessionID !== sessionID) throw new Error("Prompt identity changed")
  const recovery = await interrupt(runtime, provider, sessionID)
  const events = await persisted(client, sessionID)
  const toolCallID = verifyExecutionHistory(events, slot, messageID)
  return { recovery, sessionID, toolCallID, messageID, events }
}

/** The waiting client disconnects after the edit, before completion. No
 * prompt is sent on reconnect, including after a full runtime restart. */
export async function runSession(input: Run) {
  input.signal.throwIfAborted()
  const startedMs = performance.now()
  const { slot, turnID, home, root, signal } = input
  const provider = localProvider(slot, input.onPrompt)
  const launch = () => startRuntime({ home, root, config: provider.config, signal })
  try {
    const runtime = await launch()
    const result = await dispatch(input, provider, runtime).finally(runtime.close)
    const { sessionID, messageID, toolCallID, recovery, events } = result
    const cold = await launch()
    const replay = await persisted(cold.client, sessionID).finally(cold.close)
    const historySHA256 = digest(JSON.stringify(events.map(event => event.id)))
    const restored = digest(JSON.stringify(replay.slice(0, events.length).map(event => event.id)))
    if (restored !== historySHA256 || verifyExecutionHistory(replay, slot, messageID) !== toolCallID) {
      throw new Error("Lost original session evidence")
    }
    const recovered = { turnID, sessionID, messageID, toolCallID, originalPrompts: 1, completedEdits: 1 } as const
    return {
      recovered, proof: { slot, ...recovered, verifiedEvents: events.length, historySHA256, coldReplay: "matched" as const },
      attempt: { slot, turnID, sessionID, startedMs, ...recovery, finishedMs: performance.now(),
        localProviderCalls: provider.count(), paidUSD: 0, externalProviderCalls: 0 },
    }
  } finally { await provider.close() }
}
