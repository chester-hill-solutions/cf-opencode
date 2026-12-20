import type { ConversationState, ConversationStore, SlackTarget } from "../state"
import type { WorkExtension } from "../questions"
import { hasVerifiedStop, turnByID, type SlackHistorySource } from "../turns"
import { extensionStatus, matches } from "./turn-deadline-extension"
import { projectTurnObservation, type PersistedTurnTimeout, type TurnObservation } from "../turn-observation"
import type { ConversationTransactionStorage } from "./mutation"
import { currentClock, loadTurnDeadlineContext, stateBinding, type TurnDeadlineClock } from "./turn-deadline-clock"

/** Read the private durable clock only to project its public, non-enforcing preview. */
export async function projectStoredTurnObservation(
  store: Pick<ConversationStore, "get">,
  storage: ConversationTransactionStorage,
  now: number,
): Promise<TurnObservation> {
  const [state, timeout] = await Promise.all([
    store.get(), storage.get<PersistedTurnTimeout>("turnTimeout"),
  ])
  const context = await loadTurnDeadlineContext(storage, state, now).catch(() => undefined)
  return projectTurnObservation(state, now, timeout, context)
}

export interface SlackTurnObservation extends TurnObservation {
  extension?: Pick<WorkExtension, "minutes" | "status">
  waitingFor?: "question" | "approval"
  stopVerified?: boolean
}

interface SlackScope {
  source?: SlackHistorySource
  target: SlackTarget
  generation(): string | undefined
}

function sameThread(state: ConversationState, { source, target }: SlackScope) {
  return source && state.transport === "slack" && state.slack?.channel === target.channel &&
    state.slack.replyTs === target.replyTs && source.channel === target.channel &&
    (source.isDm ? undefined : source.threadTs ?? source.ts) === target.replyTs
}

function currentTurn(state: ConversationState, scope: SlackScope) {
  if (!state.turnID || !scope.source) return undefined
  const turn = turnByID(state, state.turnID)
  const original = turn?.slackHistorySource
  if (original && (original.key !== scope.source.key || original.teamID !== scope.source.teamID)) return undefined
  return turn
}

function decisionTime(saved: NonNullable<TurnDeadlineClock["extension"]>) {
  return saved.grant?.at ?? saved.decline?.at ?? saved.requestedAt
}

function slackPreview(state: ConversationState, clock: TurnDeadlineClock, now: number, timeout?: PersistedTurnTimeout) {
  const observation: SlackTurnObservation = projectTurnObservation(state, now, timeout, clock)
  if (!observation.deadlinePreview) return undefined
  if (clock.waiting && !observation.deadlinePreview.stopReason) observation.waitingFor = clock.waiting.kind
  const proposal = clock.extension
  if (!proposal) return observation
  if (!matches(state, proposal) || now < decisionTime(proposal)) return undefined
  observation.extension = { minutes: proposal.minutes, status: extensionStatus(state, clock, proposal, now) }
  return observation
}

async function scopedClock(storage: ConversationTransactionStorage, state: ConversationState, scope: SlackScope) {
  const binding = stateBinding(state)
  if (!binding || !sameThread(state, scope)) return undefined
  const current = await storage.transaction(tx => currentClock(tx, binding))
  if (!current || !sameThread(current.state, scope)) return undefined
  if (current.state.sessionID !== state.sessionID || current.state.phase !== state.phase) return undefined
  const turn = currentTurn(current.state, scope)
  if (binding.turnID && !turn) return undefined
  return { ...current, turn }
}

/** Keep decision and wait details out of generic state/debug responses. */
export async function projectSlackObservation(
  storage: ConversationTransactionStorage, state: ConversationState, scope: SlackScope, now = Date.now(),
): Promise<SlackTurnObservation> {
  const [timeout, current] = await Promise.all([
    storage.get<PersistedTurnTimeout>("turnTimeout"),
    scopedClock(storage, state, scope).catch(() => undefined),
  ])
  const fallback = projectTurnObservation(state, now, timeout)
  if (!current || current.clock.previousNowMs > now) return fallback
  const generation = scope.generation()
  if (current.turn && generation && current.turn.runtimeGeneration !== generation) return fallback
  if (current.turn?.cancellation?.requested) return { ...fallback, stopVerified: hasVerifiedStop(current.turn) }
  return slackPreview(current.state, current.clock, now, timeout) ?? fallback
}
