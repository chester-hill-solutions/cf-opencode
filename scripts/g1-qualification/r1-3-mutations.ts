import {
  CheckRecorder, all, any, asRecord, at, booleanField, choose, conversationPath, hasText,
  or, responseLeaks, stringField, resolveSeams, waitForPoll, type SuiteContext, type SuiteOutput,
} from "./runner"
import type { HttpResult } from "./http"
import { applyQuotaPolicies, baseQuotaPolicySeed, resetQuotaSeed } from "./seed"
import { G1C_PROMPT_COMPLETE } from "../../src/g1c-synthetic"
import {
  checkpointDiagnosticFields, checkpointRecorded, deleteConversation, historyPreserved, leaseForTarget, readDebug,
  readRecovery, readTurn, readTurns, safeErrorReason, safeResponseDiagnostic, startActiveTurn, startLifecycleTurn,
  stopIdleConversation, stopIdleConversationOutcome, turnAccepted, turnFromResult, turnIDsFromTurns, turnView,
  turnsActiveTurnID, turnsCheckpointAt, turnsPhase, turnsQueueDepth, turnsSessionID, type DebugView,
  type MutationTarget, type SafeDiagnostic, type TurnStart, type TurnView,
} from "./lifecycle-mutation"

async function prepareMutationQuota(ctx: SuiteContext): Promise<void> {
  await resetQuotaSeed(ctx.db)
  const base = baseQuotaPolicySeed(ctx.fixture.tenants, ctx.fixture.agents)
  await applyQuotaPolicies(ctx.db, {
    ...base,
    // Checkpoints archive OpenCode state plus workspace metadata; keep the
    // mutation fixture free of the small storage-cap test defaults.
    tenants: base.tenants?.map(tenant => ({ ...tenant, maxContainers: 4, storageBytes: null, storageObjects: null })),
    agents: base.agents?.map(agent => ({ ...agent, maxContainers: 4 })),
  })
}

function uniqueConversation(ctx: SuiteContext, agent: { tenantID: string; agentID: string }, channel: string, suffix: string): string {
  return `tenant:${agent.tenantID}:agent:${agent.agentID}:${channel}:g1q-${ctx.runID}-${suffix}`
}

function failureObservation(status: number, code: string | undefined, extra: Record<string, boolean | number | string> = {}) {
  return { pass: false, observed: { status, code: or(code, "turn_start_failed"), ...extra } }
}

function turnFailure(start: TurnStart, stage: string) {
  return failureObservation(start.status, start.code, {
    ...(start.reason ? { reason: start.reason } : {}), stage,
  })
}

function diagnosticObservation(start: TurnStart, stage: string) {
  if (!startAccepted(start) || !start.turnID) return turnFailure(start, stage)
  return undefined
}

async function warmLifecycleTurn(ctx: SuiteContext, target: MutationTarget, suffix: string): Promise<{
  warm?: TurnStart
  failure?: ReturnType<typeof turnFailure>
}> {
  if (!ctx.lifecycle?.settleIdleTurn) return {}
  const warm = await startLifecycleTurn(ctx, target, suffix)
  const failure = diagnosticObservation(warm, suffix)
  if (failure) return { failure }
  return { warm }
}

function stringEquals(value: string | undefined, expected: string | undefined): boolean {
  return typeof value === "string" && value === expected
}

/** restart=1 aborts the controller that served its own request; semantics follow in reads. */
function restartCycleCompleted(result: { status: number; json?: unknown }): boolean {
  const accepted = all(result.status === 200, booleanField(result.json, "ok") === true)
  return any(accepted, result.status === 500, result.status === 0)
}

function startAccepted(start: TurnStart): boolean {
  return all(turnAccepted(start), start.turnID !== undefined)
}

function failureDiagnostics(diagnostic: SafeDiagnostic | undefined): Record<string, string> {
  if (!diagnostic) return {}
  return { reason: diagnostic.reason, ...(diagnostic.stage ? { stage: diagnostic.stage } : {}) }
}

async function startIsolationObservation(ctx: SuiteContext, target: MutationTarget) {
  const before = await readDebug(ctx, target.key)
  const beforeRunning = booleanField(before.body, "containerRunning")
  const started = await startActiveTurn(ctx, target, "start")
  if (started.status !== 200 || !started.turnID) return turnFailure(started, "start_isolation_turn")
  const seams = resolveSeams(ctx)
  const poll = await waitForPoll(seams, seams.turnWaitMaxMs, seams.turnWaitPollMs, async () => {
    const [debug, lease] = await Promise.all([readDebug(ctx, target.key), leaseForTarget(ctx, target)])
    const generation = stringField(debug.body, "runtimeGeneration")
    const running = booleanField(debug.body, "containerRunning")
    const done = all(debug.result.status === 200, hasText(generation), running === true, lease.held)
    return { done, value: { debug, lease, generation, running } }
  })
  const value = poll.value ?? {
    debug: await readDebug(ctx, target.key), lease: await leaseForTarget(ctx, target),
    generation: undefined, running: undefined,
  }
  const generation = hasText(value.generation) ? value.generation : stringField(value.debug.body, "runtimeGeneration")
  const running = value.running ?? booleanField(value.debug.body, "containerRunning")
  const [recovery, turns, turn] = await Promise.all([
    readRecovery(ctx, target.key), readTurns(ctx, target), readTurn(ctx, target, started.turnID),
  ])
  const view = turnView(turn)
  const pass = all(before.result.status === 200, beforeRunning !== true, value.debug.result.status === 200,
    hasText(generation), running === true, value.lease.held, recovery.status === 200,
    !responseLeaks(value.debug.result.json, ctx))
  return {
    pass,
    observed: {
      status: value.debug.result.status, code: or(value.debug.result.code, ""),
      runtimeGenerationPresent: hasText(generation), containerRunning: running === true,
      leaseCount: value.lease.count, startMode: or(stringField(value.debug.body, "startMode"), ""),
      sessionID: choose(typeof turnsSessionID(turns) === "string", "present", "absent"),
      restored: view.recoveryRestored, secretsAbsent: !responseLeaks(value.debug.result.json, ctx),
    },
    ...(poll.polls > 1 ? { counts: { polls: poll.polls } } : {}),
  }
}

function sameTurnView(left: TurnView, right: TurnView): boolean {
  return all(left.id === right.id, left.state === right.state, left.sessionID === right.sessionID,
    left.runtimeGeneration === right.runtimeGeneration, left.accountingState === right.accountingState,
    left.cancellationRequested === right.cancellationRequested,
    left.cancellationObservedStop === right.cancellationObservedStop,
    left.cancellationSettled === right.cancellationSettled,
    left.recoveryReadable === right.recoveryReadable, left.recoveryRestored === right.recoveryRestored)
}

function sameTurnsListing(left: HttpResult, right: HttpResult): boolean {
  return all(left.status === 200, right.status === 200, turnsPhase(left) === turnsPhase(right),
    turnsActiveTurnID(left) === turnsActiveTurnID(right), turnsSessionID(left) === turnsSessionID(right),
    turnsQueueDepth(left) === turnsQueueDepth(right))
}

function validRecoveryBody(result: HttpResult): boolean {
  return all(result.status === 200, hasText(stringField(result.json, "snapshotID")),
    typeof stringField(result.json, "conversationID") === "string", Array.isArray(at(result.json, "actions")))
}

async function activeInspectionObservation(ctx: SuiteContext, target: MutationTarget) {
  const turnsBefore = await readTurns(ctx, target)
  const activeTurnID = turnsActiveTurnID(turnsBefore)
  const phase = turnsPhase(turnsBefore)
  const sessionID = turnsSessionID(turnsBefore)
  if (!activeTurnID) return { pass: false, observed: { status: turnsBefore.status, code: "no_active_turn" } }
  const [statusBefore, recoveryBefore] = await Promise.all([
    readTurn(ctx, target, activeTurnID), readRecovery(ctx, target.key),
  ])
  const recoveryAfter = await readRecovery(ctx, target.key)
  const [statusAfter, turnsAfter] = await Promise.all([
    readTurn(ctx, target, activeTurnID), readTurns(ctx, target),
  ])
  const viewBefore = turnView(statusBefore)
  const viewAfter = turnView(statusAfter)
  const passiveStable = all(sameTurnView(viewBefore, viewAfter), sameTurnsListing(turnsBefore, turnsAfter))
  const recoveryReadable = all(validRecoveryBody(recoveryBefore), validRecoveryBody(recoveryAfter),
    stringField(recoveryBefore.json, "conversationID") === stringField(recoveryAfter.json, "conversationID"))
  const flags = all(viewBefore.accountingState === "held", viewBefore.cancellationRequested === false,
    viewBefore.cancellationObservedStop === false, viewBefore.cancellationSettled === false)
  const readable = all(turnsBefore.status === 200, statusBefore.status === 200, statusAfter.status === 200,
    typeof phase === "string", typeof sessionID === "string", typeof viewBefore.runtimeGeneration === "string",
    viewBefore.recoveryReadable, flags, passiveStable, recoveryReadable,
    !responseLeaks(statusBefore.json, ctx), !responseLeaks(statusAfter.json, ctx),
    !responseLeaks(recoveryBefore.json, ctx), !responseLeaks(recoveryAfter.json, ctx))
  return {
    pass: readable,
    observed: {
      status: statusBefore.status, code: or(statusBefore.code, ""), activeTurnID: activeTurnID.slice(0, 64),
      phase: or(phase, ""), sessionID: choose(typeof sessionID === "string", "present", "absent"),
      accountingState: or(viewBefore.accountingState, ""),
      cancellationRequested: viewBefore.cancellationRequested === true,
      cancellationObservedStop: viewBefore.cancellationObservedStop === true,
      cancellationSettled: viewBefore.cancellationSettled === true,
      runtimeGenerationPresent: typeof viewBefore.runtimeGeneration === "string",
      recoveryStable: passiveStable, actionsPresent: Array.isArray(at(recoveryBefore.json, "actions")),
      restored: viewBefore.recoveryRestored, secretsAbsent: !responseLeaks(statusBefore.json, ctx),
    },
  }
}

interface RecycleScan {
  started: TurnStart
  recycled: { status: number; code?: string; ok: boolean; json?: unknown }
  recycleDiagnostic?: SafeDiagnostic
  before: DebugView
  after: DebugView
  historyBefore: string[]
  historyAfterRecycle: string[]
  historyAfter: string[]
  sessionBefore?: string
  sessionAfterRecycle?: string
  sessionAfter?: string
  checkpointBefore?: number
  checkpointAfterRecycle?: number
  genBefore?: string
  genAfter?: string
  view: TurnView
  leaked: boolean
  checkpointFields?: Record<string, boolean | string>
}

function recycleEvaluation(scan: RecycleScan) {
  const generationChanged = all(typeof scan.genBefore === "string", typeof scan.genAfter === "string",
    scan.genBefore !== scan.genAfter)
  const sameHistoryAtRecycle = all(historyPreserved(scan.historyBefore, scan.historyAfterRecycle),
    JSON.stringify(scan.historyBefore) === JSON.stringify(scan.historyAfterRecycle),
    scan.historyBefore.includes(scan.started.turnID ?? ""))
  const historyOk = all(historyPreserved(scan.historyBefore, scan.historyAfter),
    scan.historyBefore.includes(scan.started.turnID ?? ""))
  const sameSession = stringEquals(scan.sessionBefore, scan.sessionAfter)
  const sessionAtRecycle = stringEquals(scan.sessionBefore, scan.sessionAfterRecycle)
  const turnSessionMatched = stringEquals(scan.sessionBefore, scan.view.sessionID)
  const checkpointOk = checkpointRecorded(scan.checkpointBefore, scan.checkpointAfterRecycle)
  const startModeAfter = stringField(scan.after.body, "startMode")
  const recycleCompleted = restartCycleCompleted({ status: scan.recycled.status, json: scan.recycled.json })
  const pass = all(recycleCompleted, scan.before.result.status === 200,
    scan.after.result.status === 200, sameHistoryAtRecycle, sessionAtRecycle, historyOk, sameSession,
    generationChanged, checkpointOk, booleanField(scan.after.body, "containerRunning") === true,
    startModeAfter === "image", booleanField(scan.after.body, "snapshot") === false,
    scan.view.recoveryReadable, turnSessionMatched, !scan.leaked)
  const failure = recycleCompleted ? undefined : scan.recycleDiagnostic
  return {
    pass,
    observed: {
      status: scan.recycled.status,
      code: recycleCompleted ? or(scan.recycled.code, "") : or(failure?.code, or(scan.recycled.code, "")),
      ...failureDiagnostics(failure), recycled: recycleCompleted,
      startModeBefore: or(stringField(scan.before.body, "startMode"), ""), startModeAfter: or(startModeAfter, ""),
      restoredAfterRestart: scan.view.recoveryRestored, restored: scan.view.recoveryRestored,
      sameSession, sameTurnHistory: historyOk, turnHistoryPreserved: historyOk,
      checkpointBefore: or(scan.checkpointBefore, -1), checkpointAfter: or(scan.checkpointAfterRecycle, -1),
      checkpointAdvanced: checkpointOk, runtimeGenerationPresent: generationChanged,
      turnCount: scan.historyAfter.length, ...scan.checkpointFields, secretsAbsent: !scan.leaked,
    },
  }
}

async function recycleRestartObservation(ctx: SuiteContext, target: MutationTarget) {
  const started = await startLifecycleTurn(ctx, target, "recycle-start")
  const startFailure = diagnosticObservation(started, "recycle_start")
  if (startFailure) return startFailure
  const before = await readDebug(ctx, target.key)
  const turnsBefore = await readTurns(ctx, target)
  const original = {
    historyBefore: turnIDsFromTurns(turnsBefore),
    sessionBefore: turnsSessionID(turnsBefore),
    checkpointBefore: turnsCheckpointAt(turnsBefore),
    genBefore: stringField(before.body, "runtimeGeneration"),
  }
  const recycled = await ctx.client.post(conversationPath(ctx.fixture, target.key, "recycle?restart=1"), {}, {
    token: target.token,
  })
  const recycleDiagnostic = restartCycleCompleted({ status: recycled.status, json: recycled.json })
    ? undefined : safeResponseDiagnostic(recycled, "recycle_restart")
  const turnsAfterRecycle = await readTurns(ctx, target)
  const atRecycle = {
    historyAfterRecycle: turnIDsFromTurns(turnsAfterRecycle),
    sessionAfterRecycle: turnsSessionID(turnsAfterRecycle),
    checkpointAfterRecycle: turnsCheckpointAt(turnsAfterRecycle),
  }
  const warmed = await warmLifecycleTurn(ctx, target, "recycle_warm")
  if (warmed.failure) return warmed.failure
  const warm = warmed.warm
  const [after, turnsAfter] = await Promise.all([readDebug(ctx, target.key), readTurns(ctx, target)])
  const historyAfter = turnIDsFromTurns(turnsAfter)
  const viewTurnID = warm?.turnID ?? started.turnID
  if (!viewTurnID) return failureObservation(0, "turn_id_missing")
  const view = turnView(await readTurn(ctx, target, viewTurnID))
  return recycleEvaluation({
    started, before, after, view,
    recycled: { status: recycled.status, code: recycled.code,
      ok: booleanField(recycled.json, "ok") === true, json: recycled.json },
    recycleDiagnostic,
    ...original, ...atRecycle, historyAfter,
    sessionAfter: turnsSessionID(turnsAfter),
    genAfter: stringField(after.body, "runtimeGeneration"),
    leaked: responseLeaks(after.result.json, ctx),
    checkpointFields: checkpointDiagnosticFields(turnsAfter),
  })
}

interface ColdScan {
  invalidateAcceptable: boolean
  snapshotInvalidated: boolean
  before: DebugView
  after: DebugView
  recycle: { status: number; code?: string; json?: unknown }
  recycleDiagnostic?: SafeDiagnostic
  invalidateDiagnostic?: SafeDiagnostic
  checkpointBefore?: number
  checkpointAfterRecycle?: number
  genBefore?: string
  genAfter?: string
  startMode?: string
  cold: boolean
  sameSession: boolean
  historyOk: boolean
  view?: TurnView
  leaked: boolean
  checkpointFields?: Record<string, boolean | string>
}

function invalidateAcceptable(status: number, error: string): boolean {
  return any(status === 200, all(status === 404, /snapshot/i.test(error)))
}

function coldRestoreResult(scan: ColdScan) {
  const generationChanged = all(typeof scan.genBefore === "string", typeof scan.genAfter === "string",
    scan.genBefore !== scan.genAfter)
  const cycleCompleted = restartCycleCompleted(scan.recycle)
  const pass = all(scan.invalidateAcceptable, scan.snapshotInvalidated,
    cycleCompleted, scan.cold, scan.sameSession, scan.historyOk,
    typeof scan.checkpointAfterRecycle === "number", generationChanged, scan.view?.recoveryReadable === true,
    !scan.leaked)
  const failure = cycleCompleted ? (scan.invalidateAcceptable ? undefined : scan.invalidateDiagnostic)
    : scan.recycleDiagnostic
  return {
    pass,
    observed: {
      status: scan.recycle.status,
      code: pass ? or(scan.recycle.code, "") : or(failure?.code, or(scan.recycle.code, "")),
      ...(pass ? {} : failureDiagnostics(failure)),
      snapshotInvalidated: scan.snapshotInvalidated,
      coldRestoreObserved: scan.cold, startModeBefore: or(stringField(scan.before.body, "startMode"), ""),
      startModeAfter: or(scan.startMode, ""), restoredAfterRestart: or(scan.view?.recoveryRestored, false),
      restored: or(scan.view?.recoveryRestored, false), sameSession: scan.sameSession,
      sameTurnHistory: scan.historyOk, turnHistoryPreserved: scan.historyOk,
      checkpointAdvanced: typeof scan.checkpointAfterRecycle === "number",
      checkpointBefore: or(scan.checkpointBefore, -1), checkpointAfter: or(scan.checkpointAfterRecycle, -1),
      runtimeGenerationPresent: generationChanged, ...scan.checkpointFields, secretsAbsent: !scan.leaked,
    },
  }
}

async function coldRestoreObservation(ctx: SuiteContext, target: MutationTarget) {
  const before = await readDebug(ctx, target.key)
  const turnsBefore = await readTurns(ctx, target)
  const historyBefore = turnIDsFromTurns(turnsBefore)
  const sessionBefore = turnsSessionID(turnsBefore)
  const checkpointBefore = turnsCheckpointAt(turnsBefore)
  const genBefore = stringField(before.body, "runtimeGeneration")
  const invalidate = await ctx.client.post(conversationPath(ctx.fixture, target.key, "debug/snapshot/invalidate"), {}, {
    token: ctx.operatorToken,
  })
  const invalidateError = stringField(asRecord(invalidate.json), "error") ?? ""
  const accepted = invalidateAcceptable(invalidate.status, invalidateError)
  const afterInvalidate = await readDebug(ctx, target.key)
  const snapshotInvalidated = all(accepted, booleanField(afterInvalidate.body, "snapshot") === false)
  const recycle = await ctx.client.post(conversationPath(ctx.fixture, target.key, "recycle?restart=1"), {}, {
    token: target.token,
  })
  const recycleDiagnostic = restartCycleCompleted({ status: recycle.status, json: recycle.json })
    ? undefined : safeResponseDiagnostic(recycle, "cold_restore_recycle")
  const invalidateDiagnostic = accepted ? undefined : safeResponseDiagnostic(invalidate, "snapshot_invalidate")
  const turnsAfterRecycle = await readTurns(ctx, target)
  const checkpointAfterRecycle = turnsCheckpointAt(turnsAfterRecycle)
  const sessionAfterRecycle = turnsSessionID(turnsAfterRecycle)
  const warmed = await warmLifecycleTurn(ctx, target, "cold_warm")
  if (warmed.failure) return warmed.failure
  const warm = warmed.warm
  const [after, turnsAfter] = await Promise.all([readDebug(ctx, target.key), readTurns(ctx, target)])
  const historyAfter = turnIDsFromTurns(turnsAfter)
  const sessionAfter = turnsSessionID(turnsAfter)
  const latestTurnID = warm?.turnID ?? historyAfter[0]
  const view = latestTurnID ? turnView(await readTurn(ctx, target, latestTurnID)) : undefined
  const startMode = stringField(after.body, "startMode")
  const result = coldRestoreResult({
    invalidateAcceptable: accepted, snapshotInvalidated, before, after,
    recycle: { status: recycle.status, code: recycle.code, json: recycle.json },
    recycleDiagnostic, invalidateDiagnostic,
    checkpointBefore, checkpointAfterRecycle, genBefore, genAfter: stringField(after.body, "runtimeGeneration"),
    startMode,
    cold: all(startMode === "image", booleanField(after.body, "snapshot") === false,
      booleanField(after.body, "containerRunning") === true),
    sameSession: all(typeof sessionBefore === "string", sessionBefore === sessionAfter,
      sessionBefore === sessionAfterRecycle),
    historyOk: historyPreserved(historyBefore, historyAfter),
    view, leaked: responseLeaks(after.result.json, ctx),
    checkpointFields: checkpointDiagnosticFields(turnsAfter),
  })
  await stopIdleConversation(ctx, target)
  return result
}

function missingFailureMessage(recycle: { code?: string; json?: unknown; text?: string }, status: number): boolean {
  const errorText = [recycle.code, recycle.text, stringField(asRecord(recycle.json), "error")].filter(Boolean).join(" ")
  return all(status === 503, any(recycle.code === "checkpoint_invalid", /checkpoint/i.test(errorText)))
}

async function missingCheckpointOffline(ctx: SuiteContext, target: MutationTarget) {
  const turnsBefore = await readTurns(ctx, target)
  const historyBefore = turnIDsFromTurns(turnsBefore)
  const sessionBefore = turnsSessionID(turnsBefore)
  const invalidate = await ctx.client.post(conversationPath(ctx.fixture, target.key, "debug/snapshot/invalidate"), {
    missingCheckpoint: true,
  }, { token: ctx.operatorToken })
  const recycle = await ctx.client.post(conversationPath(ctx.fixture, target.key, "recycle?restart=1"), {}, {
    token: target.token,
  })
  const turnsAfter = await readTurns(ctx, target)
  const historyAfter = turnIDsFromTurns(turnsAfter)
  const visible = missingFailureMessage(recycle, recycle.status)
  const noLoss = all(historyPreserved(historyBefore, historyAfter),
    JSON.stringify(historyBefore) === JSON.stringify(historyAfter))
  const sameSession = stringEquals(sessionBefore, turnsSessionID(turnsAfter))
  const pass = all(invalidate.status === 200, visible, noLoss, sameSession)
  return {
    pass,
    observed: {
      status: recycle.status, code: or(recycle.code, ""), missingCheckpointVisible: visible,
      noStateLoss: noLoss, sameTurnHistory: noLoss, sameSession, restored: false, failVisible: visible,
      checkpointScoped: true,
    },
  }
}

function restoreFailureProbe(recovery: { json?: unknown }, turn: { json?: unknown }) {
  const local = asRecord(at(recovery.json, "local"))
  const head = asRecord(at(local, "queue", "head"))
  const message = stringField(head, "lastError") ?? stringField(local, "lastTurnError") ?? ""
  const visible = /checkpoint|missing|manifest/i.test(message)
  const view = turnView(turn)
  const terminal = any(view.state === "completed", view.state === "failed",
    view.state === "cancelled", view.state === "unknown")
  return { visible, done: any(visible, terminal), view }
}

async function missingCheckpointDeployed(ctx: SuiteContext, target: MutationTarget) {
  const remove = ctx.lifecycle?.removeCheckpointArchives
  if (!remove) return { pass: false, observed: { status: 0, code: "checkpoint_removal_seam_unavailable" } }
  const stop = await stopIdleConversationOutcome(ctx, target)
  if (!stop.stopped) {
    const turns = await readTurns(ctx, target)
    return {
      pass: false,
      observed: {
        status: stop.status, code: "conversation_stop_failed",
        reason: or(stop.reason, "stop_failed"), stage: or(stop.stage, "recycle_stop"),
        containerRunning: stop.containerRunning === true, leaseRetained: stop.leaseRetained === true,
        ...checkpointDiagnosticFields(turns),
        checkpointScoped: false, missingCheckpointVisible: false, failVisible: false,
        noStateLoss: true, restored: false,
      },
    }
  }
  const removal = await remove(target.key)
  const removed = all(removal.removed > 0, removal.code === undefined)
  if (!removed) {
    return {
      pass: false,
      observed: {
        status: 0, code: or(removal.code, "checkpoint_archive_missing"), reason: "archive_removal_failed",
        stage: "checkpoint_removal", checkpointScoped: false,
        missingCheckpointVisible: false, failVisible: false, noStateLoss: true, restored: false,
      },
    }
  }
  const turnsBefore = await readTurns(ctx, target)
  const historyBefore = turnIDsFromTurns(turnsBefore)
  const sessionBefore = turnsSessionID(turnsBefore)
  const post = await ctx.client.post(conversationPath(ctx.fixture, target.key, "messages"), {
    text: `${ctx.fixture.markers.a1} ${G1C_PROMPT_COMPLETE}`, delivery: "queue",
    idempotencyKey: `g1q-${ctx.runID}-missing-restore`,
  }, { token: target.token })
  const turnID = turnFromResult(post).id
  if (!any(post.status === 202, post.status === 200) || !turnID) {
    const diagnostic = safeResponseDiagnostic(post, "missing_restore_start")
    return {
      pass: false,
      observed: {
        status: post.status, code: or(post.code, or(diagnostic.code, "restore_turn_start_failed")),
        ...failureDiagnostics(diagnostic), checkpointScoped: true,
      },
    }
  }
  const seams = resolveSeams(ctx)
  const poll = await waitForPoll(seams, Math.max(seams.turnWaitMaxMs, 120_000), seams.turnWaitPollMs, async () => {
    const [recovery, turn] = await Promise.all([readRecovery(ctx, target.key), readTurn(ctx, target, turnID)])
    const probe = restoreFailureProbe(recovery, turn)
    return { done: probe.done, value: { visible: probe.visible } }
  })
  const visible = poll.value?.visible === true
  const turn = turnView(await readTurn(ctx, target, turnID))
  if (any(turn.state === "queued", turn.state === "accepted")) {
    await ctx.client.post(conversationPath(ctx.fixture, target.key, `turns/${encodeURIComponent(turnID)}/cancel`), {}, {
      token: target.token,
    })
  }
  const turnsAfter = await readTurns(ctx, target)
  const historyAfter = turnIDsFromTurns(turnsAfter)
  const sessionAfter = turnsSessionID(turnsAfter)
  const sameSession = stringEquals(sessionBefore, sessionAfter)
  const noLoss = all(historyPreserved(historyBefore, historyAfter), sameSession)
  await deleteConversation(ctx, target).catch(() => undefined)
  return {
    pass: all(visible, noLoss),
    observed: {
      status: post.status, code: "", checkpointScoped: true, missingCheckpointVisible: visible,
      failVisible: visible, noStateLoss: noLoss, sameTurnHistory: noLoss,
      ...checkpointDiagnosticFields(turnsAfter),
      sameSession, restored: false,
    },
    ...(poll.polls > 1 ? { counts: { polls: poll.polls } } : {}),
  }
}

async function idleCloseTimeoutObservation(ctx: SuiteContext, target: MutationTarget, error: unknown) {
  const reason = safeErrorReason(error)
  const [debug, lease, turns] = await Promise.all([
    readDebug(ctx, target.key), leaseForTarget(ctx, target), readTurns(ctx, target),
  ])
  const timeout = reason === "timeout"
  return {
    pass: false,
    observed: {
      status: debug.result.status, code: timeout ? "idle_close_timeout" : "idle_close_failed",
      reason, stage: "idle_close", phase: or(turnsPhase(turns), ""),
      containerRunning: booleanField(debug.body, "containerRunning") === true, leaseRetained: lease.held,
      checkpointBefore: or(turnsCheckpointAt(turns), -1),
      ...checkpointDiagnosticFields(turns),
      secretsAbsent: !responseLeaks(debug.result.json, ctx),
    },
  }
}

async function idleCloseObservation(ctx: SuiteContext, target: MutationTarget) {
  if (!ctx.lifecycle) return { pass: false, observed: { code: "lifecycle_seam_unavailable" } }
  const started = await startLifecycleTurn(ctx, target, "idle-start")
  const startFailure = diagnosticObservation(started, "idle_start")
  if (startFailure) return startFailure
  const turnsBefore = await readTurns(ctx, target)
  const historyBefore = turnIDsFromTurns(turnsBefore)
  const checkpointBefore = turnsCheckpointAt(turnsBefore)
  const sessionBefore = turnsSessionID(turnsBefore)
  const leaseBefore = await leaseForTarget(ctx, target)
  try {
    await ctx.lifecycle.idleClose(target.key)
  } catch (error) {
    return idleCloseTimeoutObservation(ctx, target, error)
  }
  const [after, leaseAfter, turns] = await Promise.all([
    readDebug(ctx, target.key), leaseForTarget(ctx, target), readTurns(ctx, target),
  ])
  const checkpointAfter = turnsCheckpointAt(turns)
  const closed = all(booleanField(after.body, "containerRunning") === false, !leaseAfter.held)
  const advanced = checkpointRecorded(checkpointBefore, checkpointAfter)
  const sameSession = stringEquals(sessionBefore, turnsSessionID(turns))
  const historyOk = historyPreserved(historyBefore, turnIDsFromTurns(turns))
  const resumed = await startLifecycleTurn(ctx, target, "idle-resume")
  const resumeFailure = diagnosticObservation(resumed, "idle_resume")
  if (resumeFailure) return resumeFailure
  const [resumedDebug, turnsResumed, resumedLease] = await Promise.all([
    readDebug(ctx, target.key), readTurns(ctx, target), leaseForTarget(ctx, target),
  ])
  const resumedSame = all(startAccepted(resumed), started.turnID !== resumed.turnID,
    booleanField(resumedDebug.body, "containerRunning") === true,
    stringEquals(sessionBefore, turnsSessionID(turnsResumed)), resumedLease.held)
  const pass = all(leaseBefore.held, closed, advanced, sameSession, historyOk, resumedSame)
  const observed = {
    status: after.result.status, code: or(after.result.code, ""), idleClosed: closed,
    leaseReleasedAfterStop: !leaseAfter.held, leaseReleased: !leaseAfter.held,
    checkpointAdvanced: advanced, checkpointBefore: or(checkpointBefore, -1),
    checkpointAfter: or(checkpointAfter, -1), sameSession, sameTurnHistory: historyOk,
    restoredSameSession: resumedSame, leaseBefore: leaseBefore.held,
    startModeAfter: or(stringField(after.body, "startMode"), ""), stopConfirmed: closed,
    ...checkpointDiagnosticFields(turns),
    secretsAbsent: !responseLeaks(after.result.json, ctx),
  }
  await stopIdleConversation(ctx, target)
  return { pass, observed }
}

async function leaseRenewalObservation(ctx: SuiteContext, target: MutationTarget) {
  if (!ctx.lifecycle) return { pass: false, observed: { code: "lifecycle_seam_unavailable" } }
  const before = await leaseForTarget(ctx, target)
  if (!before.held || before.expiresAt === undefined || before.id === undefined) {
    return { pass: false, observed: { status: before.status, code: "lease_renewal_no_active_lease", leaseBefore: false } }
  }
  await ctx.lifecycle.renewLease(target.key)
  const after = await leaseForTarget(ctx, target)
  const extended = all(after.held, after.id === before.id, typeof after.expiresAt === "number",
    or(after.expiresAt, 0) > or(before.expiresAt, 0))
  const pass = all(before.status === 200, after.status === 200, extended, after.id === before.id)
  return {
    pass,
    observed: {
      status: after.status, code: "", leaseRenewed: extended, expiryExtended: extended,
      leaseReleased: false, leaseRetained: after.held, leaseBefore: before.held,
    },
  }
}

interface ConcurrentScan {
  debugA: DebugView
  debugB: DebugView
  turnsA: HttpResult
  turnsB: HttpResult
  genA?: string
  genB?: string
  activeA?: string
  activeB?: string
  runningA: boolean
  runningB: boolean
}

async function concurrentScan(ctx: SuiteContext, targetA: MutationTarget, targetB: MutationTarget): Promise<ConcurrentScan | undefined> {
  const seams = resolveSeams(ctx)
  const poll = await waitForPoll(seams, seams.turnWaitMaxMs, seams.turnWaitPollMs, async () => {
    const [debugA, debugB, turnsA, turnsB] = await Promise.all([
      readDebug(ctx, targetA.key), readDebug(ctx, targetB.key), readTurns(ctx, targetA), readTurns(ctx, targetB),
    ])
    const genA = stringField(debugA.body, "runtimeGeneration")
    const genB = stringField(debugB.body, "runtimeGeneration")
    const activeA = turnsActiveTurnID(turnsA)
    const activeB = turnsActiveTurnID(turnsB)
    const runningA = booleanField(debugA.body, "containerRunning") === true
    const runningB = booleanField(debugB.body, "containerRunning") === true
    const done = all(hasText(genA), hasText(genB), runningA, runningB, activeA !== undefined, activeB !== undefined)
    return { done, value: { debugA, debugB, turnsA, turnsB, genA, genB, activeA, activeB, runningA, runningB } }
  })
  return poll.value
}

async function concurrentObservation(ctx: SuiteContext, targetA: MutationTarget, targetB: MutationTarget) {
  const startB = await startActiveTurn(ctx, targetB, "concurrent-b")
  if (startB.status !== 200 || !startB.turnID) return turnFailure(startB, "concurrent_start")
  const scan = await concurrentScan(ctx, targetA, targetB)
  if (!scan || !scan.activeA || !scan.activeB) {
    return { pass: false, observed: { status: 0, code: "concurrent_active_state_timeout", runtimeGenerationPresent: false } }
  }
  const [statusA, statusB] = await Promise.all([
    readTurn(ctx, targetA, scan.activeA), readTurn(ctx, targetB, scan.activeB),
  ])
  const viewA = turnView(statusA)
  const viewB = turnView(statusB)
  const sessionA = turnsSessionID(scan.turnsA)
  const sessionB = turnsSessionID(scan.turnsB)
  const genDistinct = all(hasText(scan.genA), hasText(scan.genB), scan.genA !== scan.genB)
  const turnGenDistinct = all(hasText(viewA.runtimeGeneration), hasText(viewB.runtimeGeneration),
    viewA.runtimeGeneration !== viewB.runtimeGeneration)
  const sessionDistinct = all(typeof sessionA === "string", typeof sessionB === "string", sessionA !== sessionB)
  const turnDistinct = scan.activeA !== scan.activeB
  const pass = all(genDistinct, turnGenDistinct, sessionDistinct, turnDistinct, scan.runningA, scan.runningB,
    viewA.recoveryReadable, viewB.recoveryReadable,
    !responseLeaks(scan.debugA.result.json, ctx), !responseLeaks(scan.debugB.result.json, ctx),
    !responseLeaks(statusA.json, ctx), !responseLeaks(statusB.json, ctx))
  return {
    pass,
    observed: {
      status: statusB.status, code: or(statusB.code, ""), runtimeGenerationPresent: genDistinct && turnGenDistinct,
      containerRunning: scan.runningA && scan.runningB, sameSession: !sessionDistinct,
      activeTurnID: scan.activeB.slice(0, 64), phase: or(turnsPhase(scan.turnsB), ""),
      queueDepth: or(turnsQueueDepth(scan.turnsB), -1),
      turnCount: turnIDsFromTurns(scan.turnsA).length + turnIDsFromTurns(scan.turnsB).length,
      secretsAbsent: all(!responseLeaks(scan.debugA.result.json, ctx), !responseLeaks(scan.debugB.result.json, ctx)),
    },
  }
}

export async function runR13Mutations(ctx: SuiteContext): Promise<SuiteOutput> {
  const recorder = new CheckRecorder("r1-3-lifecycle-mutations")
  const { fixture } = ctx
  const activeTarget: MutationTarget = {
    key: uniqueConversation(ctx, fixture.agents.a1, fixture.channels.a1, "active"),
    token: fixture.keys.tenantA.token, agent: fixture.agents.a1,
  }
  const recycleTarget: MutationTarget = {
    key: uniqueConversation(ctx, fixture.agents.a2, fixture.channels.a2, "recycle"),
    token: fixture.keys.tenantA.token, agent: fixture.agents.a2,
  }
  const idleTarget: MutationTarget = {
    key: uniqueConversation(ctx, fixture.agents.b1, fixture.channels.b1, "idle"),
    token: fixture.keys.tenantB.token, agent: fixture.agents.b1,
  }
  const concurrentTarget: MutationTarget = {
    key: uniqueConversation(ctx, fixture.agents.b2, fixture.channels.b1, "concurrent-b"),
    token: fixture.keys.tenantB.token, agent: fixture.agents.b2,
  }
  await prepareMutationQuota(ctx)
  await recorder.record("r1-3.mutation.start_isolation", "cold conversation starts one container/runtime generation", () =>
    startIsolationObservation(ctx, activeTarget))
  await recorder.record("r1-3.mutation.active_inspection", "active turn inspection and passive recovery stable", () =>
    activeInspectionObservation(ctx, activeTarget))
  await recorder.record("r1-3.mutation.recycle_restart", "recycle records checkpoint, restarts same session/turn history", () =>
    recycleRestartObservation(ctx, recycleTarget))
  await recorder.record("r1-3.mutation.cold_restore", "snapshot invalidate then restart restores from image+R2 checkpoint", () =>
    coldRestoreObservation(ctx, recycleTarget))
  await recorder.record("r1-3.mutation.idle_close", "idle close stops container, preserves checkpoint, releases lease after stop", () =>
    idleCloseObservation(ctx, idleTarget))
  await recorder.record("r1-3.mutation.concurrent_states", "two tenants run concurrently with distinct generations/sessions", () =>
    concurrentObservation(ctx, activeTarget, concurrentTarget))
  await recorder.record("r1-3.mutation.missing_checkpoint_visible", "missing checkpoint fails restore visibly without state loss", () => {
    if (ctx.lifecycle?.removeCheckpointArchives) return missingCheckpointDeployed(ctx, recycleTarget)
    return missingCheckpointOffline(ctx, recycleTarget)
  })
  await recorder.record("r1-3.mutation.lease_renewal", "lease renewal extends expiry once per renewal seam", () =>
    leaseRenewalObservation(ctx, activeTarget))
  return recorder.output(
    [
      "R1-3 mutation suite exercises start, active inspection, recycle/restart, snapshot invalidation cold restore, idle close, lease renewal, concurrent tenant states and missing-checkpoint restore failure.",
      "Deployed staging settles lifecycle turns with the G1-C zero-inference synthetic model fixture (G1C_COMPLETE); active-turn checks hold on the synthetic permission prompt (G1C_QUESTION). Turn session/recovery fields come from /turns and /turns/:id.",
      "Missing checkpoint deletes only run-scoped R2 checkpoint archives after a real recycle capture; deployed restore failure is visible on the queued admission error, while offline fakes emulate the recycle refusal.",
      "IDLE_CLOSE_SECONDS=30 is the approved staging divergence; production 300s timing remains an unmeasured residual.",
    ],
    [
      "Deployed receipts still require user-approved staging; offline fakes do not create a deployed receipt.",
      "Real production idle-close timing (IDLE_CLOSE_SECONDS=300) and real renewal job timing remain staging measurements.",
      "Checkpoint capture with unchanged fingerprints is an idempotent record, so checkpointAt may stay equal; image snapshot invalidation usually observes an already absent handle and falls back from image+R2.",
    ],
  )
}
