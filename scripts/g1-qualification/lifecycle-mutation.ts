import {
  all, asRecord, at, booleanField, conversationPath, numberField, records, resolveSeams, stringAt, stringField,
  waitForPoll, type SuiteContext,
} from "./runner"
import type { HttpResult } from "./http"
import { G1C_PROMPT_COMPLETE, G1C_PROMPT_QUESTION } from "../../src/g1c-synthetic"

export interface MutationTarget {
  key: string
  token: string
  agent: { tenantID: string; agentID: string }
}

export interface TurnStart {
  status: number
  turnID?: string
  sessionID?: string
  code?: string
  state?: string
}

export interface DebugView {
  result: HttpResult
  body: Record<string, unknown> | undefined
}

export interface LeaseView {
  status: number
  id?: string
  held: boolean
  expiresAt?: number
  count: number
}

export function turnFromResult(result: HttpResult): { id?: string; sessionID?: string } {
  const turn = asRecord(at(result.json, "turn"))
  return { id: stringField(turn, "id"), sessionID: stringField(turn, "sessionID") }
}

export async function readTurns(ctx: SuiteContext, target: MutationTarget): Promise<HttpResult> {
  return ctx.client.get(conversationPath(ctx.fixture, target.key, "turns"), { token: target.token })
}

export async function readTurn(ctx: SuiteContext, target: MutationTarget, turnID: string): Promise<HttpResult> {
  return ctx.client.get(conversationPath(ctx.fixture, target.key, `turns/${encodeURIComponent(turnID)}`), {
    token: target.token,
  })
}

export async function readDebug(ctx: SuiteContext, key: string): Promise<DebugView> {
  const result = await ctx.client.get(conversationPath(ctx.fixture, key, "debug"), { token: ctx.operatorToken })
  return { result, body: asRecord(result.json) }
}

export async function readRecovery(ctx: SuiteContext, key: string): Promise<HttpResult> {
  return ctx.client.get(conversationPath(ctx.fixture, key, "recovery"), { token: ctx.operatorToken })
}

export async function readLeases(ctx: SuiteContext): Promise<HttpResult> {
  return ctx.client.get("/api/leases", { token: ctx.operatorToken })
}

export async function startActiveTurn(ctx: SuiteContext, target: MutationTarget, suffix: string): Promise<TurnStart> {
  const result = await ctx.client.post(conversationPath(ctx.fixture, target.key, "messages"), {
    text: `${ctx.fixture.markers.a1} ${G1C_PROMPT_QUESTION}`, delivery: "queue",
    idempotencyKey: `g1q-${ctx.runID}-${suffix}`,
  }, { token: target.token })
  const turn = turnFromResult(result)
  return {
    status: result.status, ...(turn.id ? { turnID: turn.id } : {}),
    ...(turn.sessionID ? { sessionID: turn.sessionID } : {}),
    ...(result.code ? { code: result.code } : {}),
  }
}

/**
 * Start one turn for a lifecycle mutation. Deployed staging uses its deterministic
 * staging synthetic-model fixture seam so the turn settles idle; offline fakes
 * emulate the lifecycle directly with a normal turn.
 */
export async function startLifecycleTurn(ctx: SuiteContext, target: MutationTarget, suffix: string): Promise<TurnStart> {
  const settle = ctx.lifecycle?.settleIdleTurn
  if (!settle) return startActiveTurn(ctx, target, suffix)
  return settle(target.key, {
    token: target.token, text: `${ctx.fixture.markers.a1} ${G1C_PROMPT_COMPLETE}`,
    idempotencyKey: `g1q-${ctx.runID}-${suffix}`,
  })
}

export function turnAccepted(start: TurnStart): boolean {
  return start.turnID !== undefined && (start.status === 200 || start.status === 202) && start.code === undefined
}

export function turnIDsFromTurns(result: HttpResult): string[] {
  const turns = at(result.json, "turns")
  if (!Array.isArray(turns)) return []
  return turns.map(item => stringField(item, "id")).filter((id): id is string => typeof id === "string")
}

export function historyPreserved(before: readonly string[], after: readonly string[]): boolean {
  const afterSet = new Set(after)
  const kept = after.filter(id => before.includes(id))
  return before.every(id => afterSet.has(id)) && JSON.stringify(kept) === JSON.stringify(before)
}

export function turnsSessionID(result: HttpResult): string | undefined {
  return stringAt(result.json, "sessionID")
}

export function turnsPhase(result: HttpResult): string | undefined {
  return stringAt(result.json, "phase")
}

export function turnsActiveTurnID(result: HttpResult): string | undefined {
  return stringAt(result.json, "activeTurnID")
}

export function turnsQueueDepth(result: HttpResult): number | undefined {
  const value = at(result.json, "queueDepth")
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

export function turnsCheckpointAt(result: HttpResult): number | undefined {
  const value = at(result.json, "checkpointAt")
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

export function turnsItemByID(result: HttpResult, turnID: string): Record<string, unknown> | undefined {
  return records(at(result.json, "turns")).find(item => stringField(item, "id") === turnID)
}

export interface TurnView {
  id?: string
  state?: string
  sessionID?: string
  runtimeGeneration?: string
  accountingState?: string
  cancellationRequested?: boolean
  cancellationObservedStop?: boolean
  cancellationSettled?: boolean
  recoveryReadable: boolean
  recoveryRestored: boolean
}

export function turnView(result: { json?: unknown }): TurnView {
  const turn = asRecord(at(result.json, "turn"))
  const accounting = asRecord(at(turn, "accounting"))
  const cancellation = asRecord(at(turn, "cancellation"))
  const recovery = asRecord(at(turn, "recovery"))
  const available = booleanField(recovery, "available")
  const restored = booleanField(recovery, "restored")
  return {
    id: stringField(turn, "id"), state: stringField(turn, "state"), sessionID: stringField(turn, "sessionID"),
    runtimeGeneration: stringField(turn, "runtimeGeneration"),
    accountingState: stringField(accounting, "state"),
    cancellationRequested: booleanField(cancellation, "requested"),
    cancellationObservedStop: booleanField(cancellation, "observedStop"),
    cancellationSettled: booleanField(cancellation, "settled"),
    recoveryReadable: typeof available === "boolean" && typeof restored === "boolean",
    recoveryRestored: restored === true,
  }
}

export async function leaseForTarget(ctx: SuiteContext, target: MutationTarget): Promise<LeaseView> {
  const [recovery, leases] = await Promise.all([readRecovery(ctx, target.key), readLeases(ctx)])
  const conversationID = stringField(recovery.json, "conversationID")
  const active = records(at(leases.json, "active"))
  const exact = conversationID === undefined ? undefined
    : active.find(item => stringField(item, "id") === conversationID)
  const found = exact ?? active.find(item => all(
    stringField(item, "tenantID") === target.agent.tenantID,
    stringField(item, "agentID") === target.agent.agentID,
  ))
  return {
    status: leases.status, held: found !== undefined, count: active.length,
    id: stringField(found, "id"), expiresAt: numberField(found, "expiresAt"),
  }
}

/** Checkpoint capture dedupes unchanged archives, so an equal timestamp is a complete record. */
export function checkpointRecorded(before: number | undefined, after: number | undefined): boolean {
  if (typeof after !== "number") return false
  return before === undefined || after >= before
}

export async function stopIdleConversation(ctx: SuiteContext, target: MutationTarget, maxWaitMs = 30_000): Promise<boolean> {
  const started = await ctx.client.post(conversationPath(ctx.fixture, target.key, "recycle?restart=0"), {}, {
    token: target.token,
  })
  if (started.status !== 200) return false
  const seams = resolveSeams(ctx)
  const poll = await waitForPoll(seams, Math.min(maxWaitMs, seams.turnWaitMaxMs), seams.turnWaitPollMs, async () => {
    const [debug, lease] = await Promise.all([readDebug(ctx, target.key), leaseForTarget(ctx, target)])
    const running = booleanField(debug.body, "containerRunning")
    const done = debug.result.status === 200 && running === false && !lease.held
    return { done, value: done }
  })
  return poll.done
}

export async function deleteConversation(ctx: SuiteContext, target: MutationTarget): Promise<HttpResult> {
  return ctx.client.delete(conversationPath(ctx.fixture, target.key), { token: target.token })
}
