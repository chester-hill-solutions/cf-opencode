import { z } from "zod"
import { turnDigest } from "../turn-policy"
import type { NativeToolCall } from "./native-check-tools"
import type { makeClient } from "../opencode"

export const historyToolName = "slack_history"

export interface Dispatch {
  promptID: string
  digest: string
  baseline: number
}

const event = z.object({
  id: z.string().min(1), type: z.string(),
  durable: z.object({ aggregateID: z.string(), seq: z.number().int() }),
  data: z.object({
    sessionID: z.string(), inboxID: z.string().optional(), assistantMessageID: z.string().optional(),
    id: z.string().optional(), name: z.string().optional(), item: z.unknown().optional(), input: z.unknown().optional(),
    executed: z.boolean().optional(),
  }),
})
const prompt = z.object({
  type: z.literal("user"), delivery: z.literal("queue"), payload: z.object({ text: z.string() }),
})
const sync = z.object({ type: z.literal("log.synced"), aggregateID: z.string(), seq: z.number().int() })

function requireProof(ok: boolean): asserts ok {
  if (!ok) throw new Error("Unproven tool dispatch")
}

// The runtime context identifies an assistant call, not its parent. Follow the
// host's own contiguous durable log from the pre-dispatch cursor. No inference
// from the latest message, the current session alone or a submit acknowledgement.
export async function proveInvocation(client: ReturnType<typeof makeClient>, call: NativeToolCall, dispatch: Dispatch, minutes?: 15 | 30) {
  const { sessionID } = call
  const inbox = dispatch.promptID
  const rows = await client.experimental.session.log({ sessionID, after: dispatch.baseline, follow: false })
  let seq = dispatch.baseline
  const ids = new Set<string>()
  const path: string[] = []
  let synced = false
  for await (const row of rows) {
    requireProof(!synced)
    const marker = sync.safeParse(row)
    if (marker.success) {
      requireProof(marker.data.aggregateID === sessionID && marker.data.seq === seq)
      synced = true
      continue
    }
    const { id, type, durable, data } = event.parse(row)
    seq++
    requireProof(ids.size < 128 && !ids.has(id) && durable.seq === seq)
    ids.add(id)
    requireProof(durable.aggregateID === sessionID && data.sessionID === sessionID)
    if (type === "session.inbox.enqueued") {
      const { payload } = prompt.parse(data.item)
      requireProof(data.inboxID === inbox)
      requireProof(await turnDigest({ text: payload.text, delivery: "queue" }) === dispatch.digest)
    }
    checkIdentity(type, data, call, { inbox, minutes })
    if (!incidental.has(type)) path.push(type)
  }
  requireProof(synced)
  // A new session can select its model after the initial zero cursor.
  if (path[0] === "session.model.selected") path.shift()
  requireProof(path.length === invocation.length)
  requireProof(invocation.every((type, index) => path[index] === type))
}

// Only the first, unambiguous step can retrieve. A steer, second prompt,
// concurrent tool, terminal event, edit, compaction or unknown event refuses.
const invocation = [
  "session.inbox.enqueued", "session.execution.started", "session.inbox.delivered", "session.step.started",
  "session.tool.input.started", "session.tool.input.ended", "session.tool.called",
]
const incidental = new Set([
  "session.instructions.updated", "session.step.first-token", "session.step.streamed",
  "session.text.started", "session.text.ended", "session.reasoning.started", "session.reasoning.ended",
])

function checkIdentity(type: string, data: z.infer<typeof event>["data"], call: NativeToolCall, { inbox, minutes }: { inbox: string; minutes?: 15 | 30 }) {
  if (type === "session.inbox.delivered") requireProof(data.inboxID === inbox)
  if (type.startsWith("session.step.") || type.startsWith("session.tool.")) {
    requireProof(data.assistantMessageID === call.messageID)
  }
  if (type.startsWith("session.tool.")) requireProof(data.id === call.callID)
  if (type === "session.tool.input.started") requireProof(data.name === (minutes ? "request_turn_extension" : historyToolName))
  if (type === "session.tool.called") {
    const expected = minutes ? z.strictObject({ minutes: z.literal(minutes) }) : z.strictObject({})
    requireProof(data.executed === false && expected.safeParse(data.input).success)
  }
}
