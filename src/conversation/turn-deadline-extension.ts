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

function matches(state: ConversationState, proposal: Proposal) {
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

function eligible(state: ConversationState, clock: TurnDeadlineClock, input: Proposal, now: number) {
  if (!clock.maxActiveMs || now < clock.previousNowMs) return false
  const preview = previewTurnDeadline(state, now, clock)
  if (!preview || preview.due === "stop") return false
  const extra = input.minutes * 60_000
  return clock.policy.stopAfterMs + extra <= clock.maxActiveMs &&
    preview.remainingActiveMs + extra <= preview.remainingWallMs
}

function replay(grantedBy: string, owner?: string) {
  return grantedBy === owner ? "replayed" : undefined
}

function nextExtension(clock: TurnDeadlineClock, input: Proposal, at: number, owner?: string) {
  const saved = clock.extension
  if (!owner) return saved ? undefined : { ...clock, extension: { ...input, requestedAt: at } }
  if (!saved || at < saved.requestedAt) return
  const extension = { ...saved, grant: { owner, at, originalStopMs: clock.policy.stopAfterMs } }
  const policy = { ...clock.policy, stopAfterMs: clock.policy.stopAfterMs + input.minutes * 60_000 }
  return { ...clock, extension, policy }
}

// One proposal per dispatch. Keep the wait receipt sequence independent.
async function update(storage: ConversationTransactionStorage, decision: Decision, owner?: string) {
  const { binding, now = Date.now } = decision
  const input = extensionRequest.parse(decision.input)
  if (!binding.turnID) return
  return storage.transaction(async tx => {
    const current = await currentClock(tx, binding)
    if (!current || !matches(current.state, input)) return
    const { clock, state } = current
    const saved = clock.extension
    if (!sameRequest(saved, input)) return
    if (saved?.grant) return replay(saved.grant.owner, owner)
    const at = now()
    if (!eligible(state, clock, input, at)) return
    const next = nextExtension(clock, input, at, owner)
    if (next) await tx.put(TURN_DEADLINE_CLOCK_KEY, next)
    else if (owner) return
    return owner ? "granted" : "pending"
  })
}

/** Internal agent ingress only. No authority to change the clock or spend limit. */
export function requestTurnExtension(storage: ConversationTransactionStorage, decision: Decision) {
  return update(storage, decision)
}

/** Private host operation, not a public route. Reauthenticate even on replay. */
export async function grantTurnExtension(
  context: Pick<DurableObjectState, "id" | "storage">, env: Env, request: Request,
  decision: Decision,
) {
  const agent = parseConversationKey(context.id.name)
  if (!agent || request.method !== "POST") return
  const auth = await authenticateRequest(request, env, { tenantID: agent.tenantID })
  if (!auth.ok || auth.actor.kind !== "session") return
  if (await workspaceManager(request, env, auth.actor, agent) !== "owner") return
  const owner = await ownerIdentity(env, agent)
  if (!owner || owner.userID !== auth.actor.userID) return
  return update(context.storage, decision, owner.hash)
}
