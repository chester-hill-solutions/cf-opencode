import assert from "node:assert/strict"
import { DurableLogValidator } from "../../../src/durable-event-contract.ts"

import type { OpenCode } from "../../../runtime/opencode/node_modules/@opencode/client/dist/promise/index.js"

type Client = ReturnType<typeof OpenCode.make>
export const start = ["inbox.enqueued", "execution.started", "instructions.updated", "inbox.delivered", "step.started"]
const text = ["step.first-token", "text.started", "text.ended", "step.streamed", "step.ended", "execution.succeeded"]
export const tool = ["step.first-token", "tool.input.started", "tool.input.ended", "tool.called", "step.streamed"]
const roundTrip = [...start, ...tool, "tool.success", "step.ended", "step.started", ...text]
const shapes = {
  replay: [...start, ...text],
  approve: roundTrip,
  light: roundTrip,
  cancel: [...start, ...tool, "tool.failed", "step.failed", "execution.interrupted"],
}
export function checkLog(rows: unknown[], { sessionID, id, scenario }: { sessionID: string; id: string; scenario: keyof typeof shapes | "deny" }) {
  const shape = shapes[scenario === "deny" ? "cancel" : scenario]
  assert.equal(rows.length, shape.length + 1, "missing event or sync marker")
  assert.deepEqual(rows.at(-1), { type: "log.synced", aggregateID: sessionID, seq: shape.length })
  const validator = new DurableLogValidator(sessionID)
  let assistantMessageID: unknown
  const sequence = shape.map((name, index) => {
    const event = validator.push(rows[index])
    assert.ok(event, "missing event or sync marker")
    // The fixture transcript is contiguous; product replay allows reserved gaps.
    assert.equal(event.seq, index + 1, "cursor gap or duplicate")
    assert.equal(event.type, "session." + name)
    if (name === "step.started") {
      assistantMessageID = event.data.assistantMessageID
      assert.ok(assistantMessageID)
    } else if (event.data.assistantMessageID) assert.equal(event.data.assistantMessageID, assistantMessageID)
    if (name.startsWith("inbox.")) assert.equal(event.data.inboxID, id)
    return { seq: event.seq, type: event.type, version: event.version, eventID: event.id, assistantMessageID: event.data.assistantMessageID }
  })
  assert.equal(validator.push(rows.at(-1)), undefined)
  const summary = validator.finish()
  assert.equal(summary.watermark, shape.length)
  return sequence
}

export async function snapshot(client: Client, sessionID: string, after = 0) {
  const rows = []
  for await (const event of client.experimental.session.log({ sessionID, after, follow: false }, { signal: AbortSignal.timeout(20_000) })) {
    rows.push(event)
    assert.ok(rows.length <= 32)
  }
  return rows
}

export async function drop(client: Client, sessionID: string) {
  const controller = new AbortController()
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)])
  const prefix = []
  for await (const event of client.experimental.session.log({ sessionID, after: 0, follow: true }, { signal })) {
    if (event.type === "log.synced") {
      assert.equal(event.seq, prefix.at(-1)?.durable.seq)
      assert.equal(event.aggregateID, sessionID)
      controller.abort()
      break
    }
    prefix.push(event)
    assert.ok(prefix.length <= start.length)
  }
  assert.ok(controller.signal.aborted)
  // Pinned 2.6.4 publishes session.step.started lazily on first output/tool
  // activity, so the provider-held prefix stops at inbox.delivered (#463).
  assert.equal(prefix.length, start.length - 1)
  assert.equal(prefix.at(-1)?.type, "session.inbox.delivered")
  return prefix
}
