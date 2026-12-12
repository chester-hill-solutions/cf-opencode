import type { Env } from "../env"
import { conversationKey } from "../tenancy"
import { WORK_RUN_TRANSFER_SOURCE_PATH, workRunTransferSource, workRunTransferReplyFits } from "../work-run-transfer"
import { conversationStub } from "../worker-routes"
import { sha256Hex } from "../control-auth"
import type { ProviderGrant } from "./keys"
import type { ProviderResult } from "./types"

type Task = { broker?: { scope: { conversationID: string } }; grant: ProviderGrant; execution: string; turn?: string; model?: string }
type Observation = { state: "pending" | "interactive" | "failed" | "cancelled" } | { state: "completed"; result: ProviderResult }

function target(env: Env, job: Task) {
  // The slash is outside every public Work key alphabet. A client-supplied
  // conversation, alias, session, or tool argument never selects this target.
  return conversationStub(env, job.broker?.scope.conversationID ?? conversationKey(job.grant.agent, "/provider-turn-" + job.execution))
}

export async function startAgent(env: Env, job: Task, text: string, replay: boolean) {
  const response = await target(env, job).fetch("https://conversation/message" + (replay ? "/replay" : ""), {
    method: "POST", signal: AbortSignal.timeout(90_000),
    body: JSON.stringify({ text, delivery: "queue", transport: "http", model: job.model, idempotencyKey: job.execution }),
  })
  const body = await response.json<{ turn?: { id: string }; error?: string }>()
  if (body.turn?.id && /^turn_[a-f0-9-]{36}$/.test(body.turn.id)) return { turn: body.turn.id }
  if (body.error === "admission_in_progress") return { retry: true }
  return { failed: response.status }
}

export async function cancelAgent(env: Env, job: Task) {
  if (!job.turn) return
  const response = await target(env, job).fetch("https://conversation/turns/" + job.turn + "/cancel",
    { method: "POST", signal: AbortSignal.timeout(10_000) })
  if (!response.ok && response.status !== 409) throw new Error("Stop unconfirmed")
}

export async function observeAgent(env: Env, job: Task): Promise<Observation> {
  const conversation = target(env, job)
  const get = (path: string) => conversation.fetch("https://conversation" + path, { signal: AbortSignal.timeout(12_000) })
  const response = await get("/turns/" + job.turn)
  if (!response.ok) throw new Error("Turn unavailable")
  const { turn } = await response.json<{ turn: { id: string; state: string; attention?: string; settlement?: unknown } }>()
  return observed(get, job, turn)
}

async function observed(get: (path: string) => Promise<Response>, job: Task, turn: {id: string; state: string; attention?: string; settlement?: unknown}): Promise<Observation> {
  if (turn.id !== job.turn || turn.attention === "outcome_unknown") return { state: "failed" }
  if (turn.attention === "approval") return { state: "interactive" }
  if (turn.state === "cancelled") return { state: "cancelled" }
  if (["failed", "unknown"].includes(turn.state)) return { state: "failed" }
  if (turn.state !== "completed" || turn.settlement) {
    if (turn.state === "running" && await needsInput(await get("/questions"), job.turn)) return { state: "interactive" }
    return { state: "pending" }
  }
  return finalReply(get, turn.id)
}

async function finalReply(get: (path: string) => Promise<Response>, id: string): Promise<Observation> {
  // Same exact-turn terminal, settlement and digest checks as Work transfer.
  const read = await get(WORK_RUN_TRANSFER_SOURCE_PATH + id)
  if (!read.ok) return { state: "failed" }
  const { source, reply } = await read.json<{ source: unknown; reply: string }>()
  const saved = workRunTransferSource.parse(source)
  if (saved.turnID !== id || !workRunTransferReplyFits(reply) || await sha256Hex(reply) !== saved.replySHA256) return { state: "failed" }
  return { state: "completed", result: { content: reply, finishReason: "stop" } }
}

async function needsInput(response: Response, id?: string) {
  if (!response.ok) throw new Error("Question state unavailable")
  const { questions } = await response.json<{ questions: { turnID?: string }[] }>()
  return questions.some(question => !question.turnID || question.turnID === id)
}

/** The existing delete path refuses active work and unsettled accounting. */
export async function cleanAgent(env: Env, job: Task) {
  return (await target(env, job).fetch("https://conversation/delete",
    { method: "DELETE", signal: AbortSignal.timeout(30_000) })).ok
}
