import type { BrowserQuestionAccess, WorkExtension } from "../questions"
import { z } from "zod"
import { sha256Hex } from "../control-auth"
import type { ConversationState } from "../state"
import { browserQuestionTurn } from "./browser-questions"
import type { ConversationTransactionStorage } from "./mutation"
import { currentClock, extensionRequest, stateBinding } from "./turn-deadline-clock"
import { decideTurnExtension, eligible, matches } from "./turn-deadline-extension"

export const extensionOwnerHeader = "x-aboiteau-extension-owner"
export const extensionPrefix = "turn-time-"

async function snapshot(storage: ConversationTransactionStorage) {
  return storage.transaction(async tx => {
    const state = await tx.get<ConversationState>("state")
    if (!state || !browserQuestionTurn(state) || state.phase !== "running") return
    const binding = stateBinding(state)
    if (!binding?.turnID) return
    const current = await currentClock(tx, binding)
    const saved = current?.clock.extension
    if (!current || !saved || !matches(current.state, saved)) return
    return { binding, turnID: binding.turnID, saved, ...current }
  })
}

async function review(storage: ConversationTransactionStorage, owner: string) {
  const active = await snapshot(storage)
  if (!active) return
  const { binding, turnID, saved, clock, state } = active
  const { minutes, requestID, sessionID, runtimeGeneration, requestedAt } = saved
  const input = { minutes, requestID, sessionID, runtimeGeneration }
  const id = extensionPrefix + await sha256Hex(JSON.stringify([owner, binding, input, requestedAt]))
  const status = saved.grant ? "granted" : saved.decline ? "declined" :
    eligible(state, clock, input, Date.now()) ? "pending" : "unavailable"
  const view: WorkExtension = { id, turnID, minutes, status,
    activeLimitMs: clock.policy.stopAfterMs, wallLimitMs: clock.policy.wallAfterMs }
  return { view, decision: { binding, input } }
}

const headers = { "cache-control": "no-store" }

async function withExtension(response: Response, storage: ConversationTransactionStorage, owner?: string) {
  if (!owner || !response.ok) return response
  const result = await review(storage, owner)
  if (!result) return response
  const { questions } = await response.json<{ questions: unknown[] }>()
  return Response.json({ questions, extension: result.view }, { headers })
}

const answer = z.strictObject({
  turnID: z.string().min(1), minutes: extensionRequest.shape.minutes, decision: z.enum(["grant", "decline"]),
})

async function answerExtension(storage: ConversationTransactionStorage, owner: string | undefined, id: string, body: unknown) {
  if (!owner) return new Response(null, { status: 403 })
  const value = answer.safeParse(body)
  if (!value.success) return new Response(null, { status: 400 })
  const current = await review(storage, owner)
  if (!current || current.view.id !== id || current.view.turnID !== value.data.turnID ||
      current.view.minutes !== value.data.minutes) return new Response(null, { status: 409 })
  const result = await decideTurnExtension(storage, current.decision, { owner, action: value.data.decision })
  if (!result) return new Response(null, { status: 409 })
  return Response.json({ status: result }, { headers })
}

interface QuestionHandlers {
  questions(): Promise<Response>
  answer(id: string, body: unknown): Promise<Response>
}

export function withExtensionHandlers(
  request: Request, access: BrowserQuestionAccess | undefined, storage: ConversationTransactionStorage, handlers: QuestionHandlers,
): QuestionHandlers {
  const owner = access === "manager" ? request.headers.get(extensionOwnerHeader) ?? undefined : undefined
  return {
    questions: async () => withExtension(await handlers.questions(), storage, owner),
    answer: (id, body) => id.startsWith(extensionPrefix)
      ? answerExtension(storage, owner, id, body)
      : handlers.answer(id, body),
  }
}
