import { turnRepliesBackend } from "../blood/api-turn-replies"
import { providerAgent as policy } from "../blood/api-provider-agent"
import type { Env } from "../env"
import { conversationKey } from "../tenancy"
import { WORK_RUN_TRANSFER_SOURCE_PATH, workRunTransferSource } from "../work-run-transfer"
import { conversationStub } from "../worker-routes"
import { sha256Hex } from "../control-auth"
import type { ProviderGrant } from "./keys"
import type { ProviderResult } from "./types"

type Task = { broker?: { scope: { conversationID: string } }; grant: ProviderGrant; execution: string; turn?: string; model?: string }
type Observation = { state: "pending" | "interactive" | "failed" | "cancelled" } | { state: "completed"; result: ProviderResult }

function target(env: Env, job: Task) {
  // The slash is outside every public Work key alphabet. A client-supplied
  // conversation, alias, session, or tool argument never selects this target.
  return conversationStub(env, job.broker?.scope.conversationID ?? conversationKey(job.grant.agent, policy.prefix + job.execution))
}

export async function startAgent(env: Env, job: Task, text: string, replay: boolean) {
  const response = await target(env, job).fetch("https://conversation" + policy.messages[+Boolean(replay)], {
    method: "POST", signal: AbortSignal.timeout(policy.startMs),
    body: JSON.stringify({ text, delivery: policy.delivery, transport: policy.transport, model: job.model, idempotencyKey: job.execution }),
  })
  const body = await response.json<{ turn?: { id: string }; error?: string }>()
  switch (policy.start(body.turn?.id, body.error)) {
    case 0: return { turn: body.turn?.id ?? "" }
    case 1: return { retry: true }
    case 2: return { failed: response.status }
  }
}

export async function cancelAgent(env: Env, job: Task) {
  if (!policy.cancel(job.turn)) return
  const response = await target(env, job).fetch("https://conversation/turns/" + job.turn + "/cancel",
    { method: "POST", signal: AbortSignal.timeout(policy.cancelMs) })
  if (!policy.confirmed("cancel", response)) throw new Error(policy.stopError)
}

export async function observeAgent(env: Env, job: Task): Promise<Observation> {
  const conversation = target(env, job)
  const get = (path: string) => conversation.fetch("https://conversation" + path, { signal: AbortSignal.timeout(policy.readMs) })
  const response = await get("/turns/" + job.turn)
  if (!response.ok) throw new Error(policy.turnError)
  const { turn } = await response.json<{ turn: { id: string; state: string; attention?: string; settlement?: unknown } }>()
  const state = policy.observe(turn, job.turn)
  if (state === "reply") return finalReply(get, turn.id)
  if (state === "questions") {
    return { state: await needsInput(await get("/questions"), job.turn) ? "interactive" : "pending" }
  }
  return { state }
}

async function finalReply(get: (path: string) => Promise<Response>, id: string): Promise<Observation> {
  // Same exact-turn terminal, settlement and digest checks as Work transfer.
  const read = await get(WORK_RUN_TRANSFER_SOURCE_PATH + id)
  if (!read.ok) return { state: "failed" }
  const { source, reply } = await read.json<{ source: unknown; reply: string }>()
  const saved = workRunTransferSource.parse(source)
  const checks = {
    sameTurn: () => saved.turnID === id,
    fits: () => turnRepliesBackend.turnTransferReplyFits(reply),
    digest: async () => await sha256Hex(reply) === saved.replySHA256,
  }
  const [identity, size, digest] = policy.reply
  if (!checks[identity]() || !checks[size]() || !await checks[digest]()) return { state: "failed" }
  return { state: "completed", result: { content: reply, finishReason: policy.finishReason } }
}

async function needsInput(response: Response, id?: string) {
  if (!response.ok) throw new Error(policy.questionError)
  const { questions } = await response.json<{ questions: { turnID?: string }[] }>()
  return questions.some(question => policy.question(question.turnID, id))
}

/** The existing delete path refuses active work and unsettled accounting. */
export async function cleanAgent(env: Env, job: Task) {
  const response = await target(env, job).fetch("https://conversation/delete",
    { method: "DELETE", signal: AbortSignal.timeout(policy.deleteMs) })
  return policy.confirmed("delete", response)
}
