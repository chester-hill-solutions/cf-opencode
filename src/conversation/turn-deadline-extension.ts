import { authenticateRequest } from "../auth-session"
import type { Env } from "../env"
import { parseConversationKey } from "../tenancy"
import { previewTurnDeadline } from "../turn-deadline"
import { workspaceManager } from "../workspace-authority"
import { ownerIdentity } from "../workspace-owner-identity"
import {
  currentClock, extensionRequest, TURN_DEADLINE_CLOCK_KEY,
  type TurnDeadlineBinding, type TurnDeadlineClock,
} from "./turn-deadline-clock"
import type { ConversationTransactionStorage } from "./mutation"
import type { ConversationState } from "../state"
import type { z } from "zod"

interface Decision {
  binding: TurnDeadlineBinding
  input: unknown
  now?: () => number
}

type Proposal = z.infer<typeof extensionRequest>

export function matches(state: ConversationState, proposal: Proposal) {
  const turn = state.turns?.find(item => item.id === state.turnID)
  return turn?.state === "running" && !turn.cancellation?.requested &&
    turn.runtimeGeneration === proposal.runtimeGeneration &&
    state.sessionID === proposal.sessionID && turn.sessionID === proposal.sessionID
}

function sameRequest(saved: Proposal | undefined, input: Proposal) {
  if (!saved) return true
  return saved.requestID === input.requestID && saved.minutes === input.minutes &&
    saved.runtimeGeneration === input.runtimeGeneration && saved.sessionID === input.sessionID
}

export function eligible(state: ConversationState, clock: TurnDeadlineClock, input: Proposal, now: number) {
  if (!clock.maxActiveMs || now < clock.previousNowMs) return false
  const preview = previewTurnDeadline(state, now, clock)
  if (!preview || preview.due === "stop") return false
  const extra = input.minutes * 60_000
  return clock.policy.stopAfterMs + extra <= clock.maxActiveMs &&
    preview.remainingActiveMs + extra <= preview.remainingWallMs
}

export function extensionStatus(
  state: ConversationState, clock: TurnDeadlineClock, saved: NonNullable<TurnDeadlineClock["extension"]>, now: number,
) {
  if (saved.grant) return "granted"
  if (saved.decline) return "declined"
  return eligible(state, clock, saved, now) ? "pending" : "unavailable"
}

interface Ruling { owner: string; action: "grant" | "decline" }

function decided(saved: TurnDeadlineClock["extension"]): saved is NonNullable<TurnDeadlineClock["extension"]> & ({ grant: object } | { decline: object }) {
  return Boolean(saved?.grant || saved?.decline)
}

function replay(saved: NonNullable<TurnDeadlineClock["extension"]>, ruling?: Ruling) {
  if (ruling && saved[ruling.action]?.owner === ruling.owner) return "replayed"
  return undefined
}

function nextExtension(clock: TurnDeadlineClock, input: Proposal, at: number, ruling?: Ruling) {
  const saved = clock.extension
  if (!ruling) return saved ? undefined : { ...clock, extension: { ...input, requestedAt: at } }
  if (!saved || at < saved.requestedAt) return
  const { owner, action } = ruling
  if (action === "decline") return { ...clock, extension: { ...saved, decline: { owner, at } } }
  const extension = { ...saved, grant: { owner, at, originalStopMs: clock.policy.stopAfterMs } }
  const policy = { ...clock.policy, stopAfterMs: clock.policy.stopAfterMs + input.minutes * 60_000 }
  return { ...clock, extension, policy }
}

// One proposal per dispatch. Keep the wait receipt sequence independent.
export async function decideTurnExtension(storage: ConversationTransactionStorage, decision: Decision, ruling?: Ruling) {
  const { binding, now = Date.now } = decision
  const input = extensionRequest.parse(decision.input)
  if (!binding.turnID) return
  return storage.transaction(async tx => {
    const current = await currentClock(tx, binding)
    if (!current || !matches(current.state, input)) return
    const { clock, state } = current
    const saved = clock.extension
    if (!sameRequest(saved, input)) return
    if (decided(saved)) return replay(saved, ruling)
    const at = now()
    if (!eligible(state, clock, input, at)) return
    const next = nextExtension(clock, input, at, ruling)
    if (next) await tx.put(TURN_DEADLINE_CLOCK_KEY, next)
    else if (ruling) return
    return ruling ? outcome(ruling) : "pending"
  })
}

function outcome(ruling: Ruling) {
  return ruling.action === "grant" ? "granted" : "declined"
}

/** Internal agent ingress only. No authority to change the clock or spend limit. */
export function requestTurnExtension(storage: ConversationTransactionStorage, decision: Decision) {
  return decideTurnExtension(storage, decision)
}

/** Private host operation, not a public route. Reauthenticate even on replay. */
export async function grantTurnExtension(
  context: Pick<DurableObjectState, "id" | "storage">, env: Env, request: Request,
  decision: Decision,
) {
  if (request.method !== "POST") return
  const owner = await extensionOwner(request, env, context.id.name)
  if (owner) return decideTurnExtension(context.storage, decision, { owner, action: "grant" })
  return undefined
}

export async function extensionOwner(request: Request, env: Env, key?: string) {
  const agent = parseConversationKey(key)
  if (!agent) return
  const auth = await authenticateRequest(request, env, { tenantID: agent.tenantID })
  if (!auth.ok || auth.actor.kind !== "session") return
  if (await workspaceManager(request, env, auth.actor, agent) !== "owner") return
  const owner = await ownerIdentity(env, agent)
  if (!owner || owner.userID !== auth.actor.userID) return
  return owner.hash
}
