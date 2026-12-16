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
  reason?: string
  state?: string
}

export interface SafeDiagnostic {
  status: number
  code: string
  reason: string
  stage?: string
}

export interface StopOutcome {
  stopped: boolean
  status: number
  code?: string
  reason?: string
  stage?: string
  containerRunning?: boolean
  leaseRetained?: boolean
}

const SAFE_ERROR_REASONS: ReadonlyArray<readonly [RegExp, string]> = [
  [/checkpoint failed|not recycling/i, "checkpoint_failed"],
  [/stream did not drain/i, "stream_not_drained"],
  [/container stop was not confirmed/i, "stop_not_confirmed"],
  [/lease release is pending/i, "lease_release_pending"],
  [/conversation has unresolved work/i, "unresolved_work"],
  [/runtime upgrade is pending/i, "runtime_upgrade_pending"],
  [/workspace cleanup pending/i, "workspace_cleanup_pending"],
  [/final reply delivery is pending/i, "final_reply_pending"],
  [/provider repair pending/i, "provider_repair_pending"],
  [/check execution or delivery is unresolved/i, "check_execution_unresolved"],
  [/lifecycle jobs are sealed/i, "lifecycle_jobs_sealed"],
  [/container idle close is pending/i, "idle_close_pending"],
  [/checkpoint manifest .* missing/i, "checkpoint_archive_missing"],
  [/model.*unavailable/i, "model_unavailable"],
  [/not found/i, "not_found"],
  [/unauthorized|operator token required/i, "unauthorized"],
]

export function safeLifecycleToken(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim().toLowerCase()
  return /^[a-z0-9_.-]{1,80}$/.test(trimmed) ? trimmed : undefined
}

function diagnosticCode(result: HttpResult, body: Record<string, unknown> | undefined): string {
  const token = safeLifecycleToken(result.code) ?? safeLifecycleToken(body?.code)
  if (token) return token
  if (result.status >= 400 || result.status === 0) return `http_${result.status}`
  return ""
}

function diagnosticReason(result: HttpResult, body: Record<string, unknown> | undefined): string {
  const errorText = stringField(body, "error") ?? ""
  const mapped = SAFE_ERROR_REASONS.find(([pattern]) => pattern.test(errorText))?.[1]
  if (mapped) return mapped
  const token = safeLifecycleToken(body?.code) ?? safeLifecycleToken(result.error)
  if (token) return token
  if (result.status === 0) return "transport_error"
  if (result.status >= 400) return `http_${result.status}`
  return "unknown"
}

export function safeResponseDiagnostic(result: HttpResult, stage?: string): SafeDiagnostic {
  const body = asRecord(result.json)
  const safeStage = safeLifecycleToken(stage)
  return {
    status: result.status, code: diagnosticCode(result, body), reason: diagnosticReason(result, body),
    ...(safeStage ? { stage: safeStage } : {}),
  }
}

export function checkpointDiagnosticFields(result: HttpResult): Record<string, boolean | string> {
  const source = asRecord(at(result.json, "sourceRecovery"))
  if (!source) return {}
  const pending = booleanField(source, "checkpointPending")
  const failure = asRecord(source.workspaceFailure)
  const phase = safeLifecycleToken(stringField(failure, "phase"))
  const reason = safeLifecycleToken(stringField(failure, "reason"))
  return {
    ...(typeof pending === "boolean" ? { checkpointPending: pending } : {}),
    ...(phase ? { checkpointFailurePhase: phase } : {}),
    ...(reason ? { checkpointFailureReason: reason } : {}),
  }
}

export function safeErrorReason(error: unknown): string {
  if (typeof error !== "object" || error === null) return "exception"
  const record = error as { code?: unknown; message?: unknown }
  const code = safeLifecycleToken(record.code)
  if (code) return ["idle_close_timeout", "lease_renewal_timeout", "lease_renewal_no_active_lease"].includes(code)
    ? "timeout" : code
  const message = safeLifecycleToken(record.message)
  if (message) return ["idle_close_timeout", "lease_renewal_timeout"].includes(message) ? "timeout" : message
  return "exception"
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
  const failure = result.status === 200 || result.status === 202 ? undefined : safeResponseDiagnostic(result, "turn_start")
  return {
    status: result.status, ...(turn.id ? { turnID: turn.id } : {}),
    ...(turn.sessionID ? { sessionID: turn.sessionID } : {}),
    ...(result.code ? { code: result.code } : failure?.code ? { code: failure.code } : {}),
    ...(failure?.reason ? { reason: failure.reason } : {}),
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

export async function stopIdleConversationOutcome(
  ctx: SuiteContext, target: MutationTarget, maxWaitMs = 30_000,
): Promise<StopOutcome> {
  const [initialDebug, initialLease] = await Promise.all([readDebug(ctx, target.key), leaseForTarget(ctx, target)])
  const runningNow = booleanField(initialDebug.body, "containerRunning")
  if (runningNow !== true && !initialLease.held) {
    return { stopped: true, status: initialDebug.result.status, stage: "already_stopped" }
  }
  const started = await ctx.client.post(conversationPath(ctx.fixture, target.key, "recycle?restart=0"), {}, {
    token: target.token,
  })
  if (started.status !== 200) {
    const diagnostic = safeResponseDiagnostic(started, "recycle_stop")
    return {
      stopped: false, status: diagnostic.status, code: diagnostic.code, reason: diagnostic.reason,
      ...(diagnostic.stage ? { stage: diagnostic.stage } : {}),
      containerRunning: runningNow === true, leaseRetained: initialLease.held,
    }
  }
  const seams = resolveSeams(ctx)
  const poll = await waitForPoll(seams, Math.min(maxWaitMs, seams.turnWaitMaxMs), seams.turnWaitPollMs, async () => {
    const [debug, lease] = await Promise.all([readDebug(ctx, target.key), leaseForTarget(ctx, target)])
    const running = booleanField(debug.body, "containerRunning")
    const done = all(debug.result.status === 200, running === false, !lease.held)
    return { done, value: done }
  })
  if (poll.done) return { stopped: true, status: started.status, stage: "stopped" }
  const [endDebug, endLease] = await Promise.all([readDebug(ctx, target.key), leaseForTarget(ctx, target)])
  const endRunning = booleanField(endDebug.body, "containerRunning") === true
  return {
    stopped: false, status: started.status, code: "stop_timeout",
    reason: endRunning ? "container_still_running" : "lease_still_held", stage: "stop_poll",
    containerRunning: endRunning, leaseRetained: endLease.held,
  }
}

export async function stopIdleConversation(ctx: SuiteContext, target: MutationTarget, maxWaitMs = 30_000): Promise<boolean> {
  return (await stopIdleConversationOutcome(ctx, target, maxWaitMs)).stopped
}

export async function deleteConversation(ctx: SuiteContext, target: MutationTarget): Promise<HttpResult> {
  return ctx.client.delete(conversationPath(ctx.fixture, target.key), { token: target.token })
}
