import { z } from "zod"
import { slots } from "../../integrations/harness/objective-spec"

// Frozen execution checker and approved output trees from the zero-spend local profile.
// An offline preview can compare these identifiers but cannot authenticate a receipt.
const checker = "833e087fd9818dd4db140d7d563dbd263c72926f252ae9374a513e5c8d5f3221"
const trees = {
  contract: "5971fa6932c1777aaf3eca7afa100c9f2fc69254",
  consumer: "8282b887d277c69994cebc67c7c9066f648e19c9",
  integration: "f6b33aa0ad84aabb17a75c7288f27c3e2166405b",
}

export const digest = z.string().regex(/^[a-f0-9]{64}$/)
export const turn = z.string().regex(/^turn_[a-f0-9-]{36}$/)
export const sessionID = z.string().regex(/^ses_[0-9a-zA-Z]{1,120}$/)
export const toolCallID = z.enum(["edit_contract", "edit_consumer"])
const identity = { slot: z.enum(slots), turnID: turn }
const time = z.number().nonnegative()
const usage = { localProviderCalls: z.int().positive(), externalProviderCalls: z.literal(0), paidUSD: z.literal(0) }
const attempt = z.strictObject({
  ...identity, ...usage, sessionID, startedMs: time, finishedMs: time, interruptedMs: time,
  resumedMs: time, durationMs: time, recoveryMs: time, status: z.literal("accepted"),
}).refine(row => row.startedMs <= row.interruptedMs && row.resumedMs <= row.finishedMs &&
  row.durationMs === row.finishedMs - row.startedMs && row.recoveryMs === row.resumedMs - row.interruptedMs)
const context = z.strictObject({
  ...identity, contextSHA256: digest, delivery: z.enum(["none", "delivered"]), deliveryDigest: digest.optional(),
  dependency: z.enum(["base", "changed"]), gaps: z.array(z.string().max(120)).max(3),
  inclusion: z.literal("observed"), modelConsumption: z.literal("unknown"),
})

export const recovery = z.strictObject({
  turnID: turn, sessionID, toolCallID, messageID: z.string().regex(/^msg_turn_[a-f0-9-]{36}$/),
  originalPrompts: z.literal(1), completedEdits: z.literal(1),
})
const replay = recovery.extend({
  slot: z.enum(slots), verifiedEvents: z.int().positive(), historySHA256: digest, coldReplay: z.literal("matched"),
})
export const execution = z.strictObject({
  recoveredSessions: z.tuple([replay, replay]).optional(),
  checkerSHA256: digest, status: z.literal("accepted"), findings: z.tuple([]), incorporation: z.literal("confirmed"),
  contexts: z.tuple([context, context]),
  metrics: z.strictObject({
    ...usage, provider: z.literal("scripted-loopback"), liveModelSuccess: z.literal("unmeasured"),
    taskAttempts: z.literal(2), successfulTasks: z.literal(2), rejectedTasks: z.literal(0), unknownTasks: z.literal(0),
    elapsedMs: time, attempts: z.tuple([attempt, attempt]),
  }),
})

type Worker = { slot: typeof slots[number]; turnID: string; sessionID: string; toolCallID: string; tree: string }
type Execution = {
  workers: [Worker, Worker]; execution: z.infer<typeof execution>; recoveredSession: z.infer<typeof recovery>
  coordination: { message: { digest: string } }; integration: { tree: string; contractSHA256: string }
}

function consistentUsage({ metrics }: Execution["execution"]) {
  const [first, second] = metrics.attempts
  return metrics.localProviderCalls === first.localProviderCalls + second.localProviderCalls &&
    first.finishedMs <= second.startedMs && metrics.elapsedMs === second.finishedMs - first.startedMs
}

function boundSession(data: Execution) {
  const [first, second] = data.workers
  const row = data.recoveredSession
  return row.sessionID === first.sessionID && first.sessionID !== second.sessionID &&
    row.turnID === first.turnID && row.messageID === "msg_" + first.turnID && row.toolCallID === first.toolCallID
}

function boundContext({ execution, coordination }: Execution) {
  const [a, b] = execution.contexts
  return a.delivery === "none" && a.deliveryDigest === undefined && a.dependency === "base" &&
    b.delivery === "delivered" && b.deliveryDigest === coordination.message.digest && b.dependency === "changed"
}

function replayMatches({ workers, execution }: Execution, index: 0 | 1) {
  const worker = workers[index]
  const row = execution.recoveredSessions?.[index]
  return !row || (row.slot === worker.slot && row.sessionID === worker.sessionID && row.toolCallID === worker.toolCallID &&
    row.turnID === worker.turnID && row.messageID === "msg_" + worker.turnID)
}

function assigned(data: Execution, index: 0 | 1) {
  const worker = data.workers[index]
  const attempt = data.execution.metrics.attempts[index]
  const context = data.execution.contexts[index]
  return replayMatches(data, index) && worker.turnID === attempt.turnID && worker.sessionID === attempt.sessionID &&
    worker.turnID === context.turnID && worker.slot === attempt.slot && worker.slot === context.slot &&
    worker.toolCallID === "edit_" + worker.slot
}

export function validateExecution(data: Execution) {
  if (!boundSession(data) || !boundContext(data) || !assigned(data, 0) || !assigned(data, 1) || !consistentUsage(data.execution)) {
    throw new Error("Inconsistent execution evidence")
  }
  return data.execution.checkerSHA256 === checker && data.integration.tree === trees.integration &&
    data.integration.contractSHA256 === "67fcb22eca3395daed33fd2f4e5dfb347a16b0a4e0ca75356df42a65ff19a67e" &&
    data.workers.every(worker => worker.tree === trees[worker.slot])
}
