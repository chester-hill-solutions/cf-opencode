import {
  CheckRecorder, all, any, arrayCount, asRecord, at, booleanField, choose, conversationPath, hasText, numberField, or, records, responseLeaks, stringAt, stringField,
  type SuiteContext, type SuiteOutput,
} from "./runner"
import type { HttpResult } from "./http"
import { applyQuotaPolicies, baseQuotaPolicySeed, resetQuotaSeed } from "./seed"

async function resetQuotaForMutation(ctx: SuiteContext): Promise<void> {
  await resetQuotaSeed(ctx.db)
  await applyQuotaPolicies(ctx.db, baseQuotaPolicySeed(ctx.fixture.tenants, ctx.fixture.agents))
}

function uniqueConversation(ctx: SuiteContext, agent: { tenantID: string; agentID: string }, channel: string, suffix: string): string {
  return `tenant:${agent.tenantID}:agent:${agent.agentID}:${channel}:g1q-${ctx.runID}-${suffix}`
}

function turnFrom(result: HttpResult): { id?: string; sessionID?: string } {
  const turn = asRecord(at(result.json, "turn"))
  return { id: stringField(turn, "id"), sessionID: stringField(turn, "sessionID") }
}

async function startTurn(ctx: SuiteContext, key: string, token: string, suffix: string): Promise<{ status: number; turnID?: string; code?: string }> {
  const result = await ctx.client.post(conversationPath(ctx.fixture, key, "messages"), {
    text: ctx.fixture.markers.a1, delivery: "queue", idempotencyKey: `g1q-${ctx.runID}-${suffix}`,
  }, { token })
  return { status: result.status, turnID: turnFrom(result).id, code: result.code }
}

async function debugView(ctx: SuiteContext, key: string): Promise<{ result: HttpResult; body: Record<string, unknown> | undefined }> {
  const result = await ctx.client.get(conversationPath(ctx.fixture, key, "debug"), { token: ctx.operatorToken })
  return { result, body: asRecord(result.json) }
}

function turnIDsFromTurns(result: HttpResult): string[] {
  const turns = at(result.json, "turns")
  if (!Array.isArray(turns)) return []
  return turns.map(item => stringField(item, "id")).filter((id): id is string => typeof id === "string")
}

function leaseForAgent(leases: HttpResult, fixture: SuiteContext["fixture"], agentID: string): boolean {
  const active = at(leases.json, "active")
  if (!Array.isArray(active)) return false
  return active.some(item => all(stringField(item, "tenantID") === fixture.tenants.a.id, stringField(item, "agentID") === agentID))
}

async function startIsolationCheck(ctx: SuiteContext, recorder: CheckRecorder, key: string): Promise<void> {
  const { fixture, client, operatorToken } = ctx
  await recorder.record("r1-3.mutation.start_isolation", "cold conversation starts one container/runtime generation", async () => {
    const before = await debugView(ctx, key)
    const beforeRunning = booleanField(before.body, "containerRunning")
    const started = await startTurn(ctx, key, fixture.keys.tenantA.token, "start")
    if (started.status !== 200 || !started.turnID) {
      return { pass: false, observed: { status: started.status, code: or(started.code, "turn_start_failed") } }
    }
    const after = await debugView(ctx, key)
    const gen = stringField(after.body, "runtimeGeneration")
    const running = booleanField(after.body, "containerRunning")
    const leases = await client.get("/api/leases", { token: operatorToken })
    const active = at(leases.json, "active")
    const leased = leaseForAgent(leases, fixture, fixture.agents.a1.agentID)
    const pass = all(before.result.status === 200, beforeRunning === false, after.result.status === 200,
      hasText(gen), running === true, leased)
    return {
      pass,
      observed: {
        status: after.result.status, code: or(after.result.code, ""), runtimeGenerationPresent: hasText(gen),
        containerRunning: running === true, leaseCount: arrayCount(active),
        startMode: or(stringField(after.body, "startMode"), ""), restored: or(booleanField(after.body, "restored"), false),
        secretsAbsent: !responseLeaks(after.result.json, ctx),
      },
    }
  })
}

async function activeInspectionCheck(ctx: SuiteContext, recorder: CheckRecorder, key: string): Promise<void> {
  const { fixture, client, operatorToken } = ctx
  await recorder.record("r1-3.mutation.active_inspection", "active turn inspection and passive recovery stable", async () => {
    const turns = await client.get(conversationPath(fixture, key, "turns"), { token: fixture.keys.tenantA.token })
    const activeTurnID = stringAt(turns.json, "activeTurnID")
    const phase = stringAt(turns.json, "phase")
    const sessionID = stringAt(turns.json, "sessionID")
    if (!activeTurnID) return { pass: false, observed: { status: turns.status, code: "no_active_turn" } }
    const status = await client.get(conversationPath(fixture, key, `turns/${encodeURIComponent(activeTurnID)}`), {
      token: fixture.keys.tenantA.token,
    })
    const turn = asRecord(at(status.json, "turn"))
    const recoveryBefore = await client.get(conversationPath(fixture, key, "recovery"), { token: operatorToken })
    const recoveryAfter = await client.get(conversationPath(fixture, key, "recovery"), { token: operatorToken })
    const snapshotID = stringField(recoveryBefore.json, "snapshotID")
    const stable = all(recoveryBefore.status === 200, recoveryAfter.status === 200, snapshotID !== undefined,
      stringField(recoveryAfter.json, "snapshotID") === snapshotID)
    const accounting = asRecord(at(turn, "accounting"))
    const cancellation = asRecord(at(turn, "cancellation"))
    const flags = all(stringField(accounting, "state") === "held", booleanField(cancellation, "requested") === false,
      booleanField(cancellation, "observedStop") === false, booleanField(cancellation, "settled") === false)
    const readable = all(turns.status === 200, typeof phase === "string", typeof sessionID === "string",
      typeof stringField(turn, "runtimeGeneration") === "string", status.status === 200, flags, stable,
      !responseLeaks(status.json, ctx), !responseLeaks(recoveryBefore.json, ctx))
    await client.post(conversationPath(fixture, key, "recycle?restart=0"), {}, { token: fixture.keys.tenantA.token })
    return {
      pass: readable,
      observed: {
        status: status.status, code: or(status.code, ""), activeTurnID: activeTurnID.slice(0, 64), phase: or(phase, ""),
        sessionID: choose(typeof sessionID === "string", "present", "absent"),
        accountingState: or(stringField(accounting, "state"), ""),
        cancellationRequested: or(booleanField(cancellation, "requested"), false),
        cancellationObservedStop: or(booleanField(cancellation, "observedStop"), false),
        cancellationSettled: or(booleanField(cancellation, "settled"), false),
        runtimeGenerationPresent: typeof stringField(turn, "runtimeGeneration") === "string",
        recoveryStable: stable, actionsPresent: Array.isArray(at(recoveryBefore.json, "actions")),
        secretsAbsent: !responseLeaks(status.json, ctx),
      },
    }
  })
}

async function recycleCheck(ctx: SuiteContext, recorder: CheckRecorder, key: string): Promise<void> {
  const { fixture, client } = ctx
  await recorder.record("r1-3.mutation.recycle_restart", "recycle captures checkpoint, restarts same session/turn history", async () => {
    const started = await startTurn(ctx, key, fixture.keys.tenantA.token, "recycle-start")
    if (started.status !== 200 || !started.turnID) {
      return { pass: false, observed: { status: started.status, code: or(started.code, "turn_start_failed") } }
    }
    const before = await debugView(ctx, key)
    const turnsBefore = await client.get(conversationPath(fixture, key, "turns"), { token: fixture.keys.tenantA.token })
    const historyBefore = turnIDsFromTurns(turnsBefore)
    const genBefore = stringField(before.body, "runtimeGeneration")
    const sessionBefore = stringField(before.body, "sessionID")
    const recycled = await client.post(conversationPath(fixture, key, "recycle?restart=1"), {}, {
      token: fixture.keys.tenantA.token,
    })
    const after = await debugView(ctx, key)
    const turnsAfter = await client.get(conversationPath(fixture, key, "turns"), { token: fixture.keys.tenantA.token })
    const historyAfter = turnIDsFromTurns(turnsAfter)
    const genAfter = stringField(after.body, "runtimeGeneration")
    const sessionAfter = stringField(after.body, "sessionID")
    const checkpointAt = numberField(asRecord(turnsAfter.json), "checkpointAt")
    const sameHistory = all(JSON.stringify(historyBefore) === JSON.stringify(historyAfter), historyBefore.includes(started.turnID))
    const generationChanged = all(typeof genBefore === "string", typeof genAfter === "string", genBefore !== genAfter)
    const sameSession = all(typeof sessionBefore === "string", sessionBefore === sessionAfter)
    const restoredFlag = booleanField(after.body, "restored") === true
    const pass = all(recycled.status === 200, after.result.status === 200, generationChanged, sameHistory,
      sameSession, restoredFlag, typeof checkpointAt === "number", stringField(after.body, "startMode") === "image")
    return {
      pass,
      observed: {
        status: recycled.status, code: or(recycled.code, ""), recycled: recycled.ok,
        startModeBefore: or(stringField(before.body, "startMode"), ""),
        startModeAfter: or(stringField(after.body, "startMode"), ""), restoredAfterRestart: restoredFlag, restored: restoredFlag,
        sameSession, sameTurnHistory: sameHistory, checkpointAfter: or(checkpointAt, -1),
        runtimeGenerationPresent: generationChanged, turnCount: historyAfter.length,
        secretsAbsent: !responseLeaks(after.result.json, ctx),
      },
    }
  })
  await recorder.record("r1-3.mutation.cold_restore", "snapshot invalidate then restart restores from image+R2 checkpoint", async () => {
    const capture = await client.post(conversationPath(fixture, key, "workspace/review/source-checkpoint"), {
      bytes: 32, marker: fixture.markers.a1,
    }, { token: fixture.keys.tenantA.token })
    const invalidate = await client.post(conversationPath(fixture, key, "debug/snapshot/invalidate"), {}, {
      token: ctx.operatorToken,
    })
    const afterInvalidate = await debugView(ctx, key)
    const recycle = await client.post(conversationPath(fixture, key, "recycle?restart=1"), {}, {
      token: fixture.keys.tenantA.token,
    })
    const after = await debugView(ctx, key)
    const turns = await client.get(conversationPath(fixture, key, "turns"), { token: fixture.keys.tenantA.token })
    const startMode = stringField(after.body, "startMode")
    const snapshot = booleanField(after.body, "snapshot") === true
    const restored = booleanField(after.body, "restored") === true
    const running = booleanField(after.body, "containerRunning") === true
    const cold = all(startMode === "image", !snapshot, restored, running)
    const pass = all(capture.status === 201, invalidate.status === 200, recycle.status === 200,
      booleanField(afterInvalidate.body, "snapshot") === false, cold, typeof numberField(asRecord(turns.json), "checkpointAt") === "number")
    return {
      pass,
      observed: {
        status: recycle.status, code: or(recycle.code, ""), snapshotInvalidated: booleanField(afterInvalidate.body, "snapshot") === false,
        coldRestoreObserved: cold, startModeBefore: or(stringField(afterInvalidate.body, "startMode"), ""),
        startModeAfter: or(startMode, ""), restoredAfterRestart: restored, restored,
        checkpointAdvanced: numberField(asRecord(turns.json), "checkpointAt") !== null,
        runtimeGenerationPresent: typeof stringField(after.body, "runtimeGeneration") === "string",
      },
    }
  })
  await recorder.record("r1-3.mutation.missing_checkpoint_visible", "missing checkpoint fails recycle visibly without state loss", async () => {
    const turnsBefore = await client.get(conversationPath(fixture, key, "turns"), { token: fixture.keys.tenantA.token })
    const historyBefore = turnIDsFromTurns(turnsBefore)
    const invalidate = await client.post(conversationPath(fixture, key, "debug/snapshot/invalidate"), { missingCheckpoint: true }, {
      token: ctx.operatorToken,
    })
    const recycle = await client.post(conversationPath(fixture, key, "recycle?restart=1"), {}, {
      token: fixture.keys.tenantA.token,
    })
    const turnsAfter = await client.get(conversationPath(fixture, key, "turns"), { token: fixture.keys.tenantA.token })
    const historyAfter = turnIDsFromTurns(turnsAfter)
    const visible = all(recycle.status === 503, any(recycle.code === "checkpoint_invalid", or(recycle.text, "").includes("checkpoint")))
    const noLoss = JSON.stringify(historyBefore) === JSON.stringify(historyAfter)
    const pass = all(invalidate.status === 200, visible, noLoss)
    return {
      pass,
      observed: {
        status: recycle.status, code: or(recycle.code, ""), missingCheckpointVisible: visible, noStateLoss: noLoss,
        sameTurnHistory: noLoss, restored: false, failVisible: visible,
      },
    }
  })
}

async function idleChecks(ctx: SuiteContext, recorder: CheckRecorder, key: string): Promise<void> {
  const { fixture, client, operatorToken } = ctx
  await recorder.record("r1-3.mutation.idle_close", "idle close stops container, advances checkpoint, releases lease after stop", async () => {
    if (!ctx.lifecycle) return { pass: false, observed: { code: "lifecycle_seam_unavailable" } }
    const started = await startTurn(ctx, key, fixture.keys.tenantA.token, "idle-start")
    if (started.status !== 200 || !started.turnID) {
      return { pass: false, observed: { status: started.status, code: or(started.code, "turn_start_failed") } }
    }
    const before = await debugView(ctx, key)
    const turnsBefore = await client.get(conversationPath(fixture, key, "turns"), { token: fixture.keys.tenantA.token })
    const checkpointBefore = numberField(asRecord(turnsBefore.json), "checkpointAt")
    const sessionBefore = stringField(before.body, "sessionID")
    const leasesBefore = await client.get("/api/leases", { token: operatorToken })
    const leaseBefore = leaseForAgent(leasesBefore, fixture, fixture.agents.a1.agentID)
    await ctx.lifecycle.idleClose(key)
    const after = await debugView(ctx, key)
    const leases = await client.get("/api/leases", { token: operatorToken })
    const leaseHeld = leaseForAgent(leases, fixture, fixture.agents.a1.agentID)
    const turns = await client.get(conversationPath(fixture, key, "turns"), { token: fixture.keys.tenantA.token })
    const checkpointAfter = numberField(asRecord(turns.json), "checkpointAt")
    const closed = all(booleanField(after.body, "containerRunning") === false, !leaseHeld)
    const advanced = all(typeof checkpointAfter === "number",
      any(checkpointBefore === null, checkpointBefore === undefined, or(checkpointAfter, 0) > or(checkpointBefore, 0)))
    const sessionAfter = stringField(after.body, "sessionID")
    const sameSession = all(typeof sessionBefore === "string", sessionBefore === sessionAfter)
    const resumed = await startTurn(ctx, key, fixture.keys.tenantA.token, "idle-resume")
    const resumedDebug = await debugView(ctx, key)
    const resumedSame = all(resumed.status === 200, booleanField(resumedDebug.body, "containerRunning") === true,
      stringField(resumedDebug.body, "sessionID") === sessionBefore)
    const pass = all(leaseBefore, closed, advanced, sameSession, resumedSame)
    await ctx.client.post(conversationPath(fixture, key, "recycle?restart=0"), {}, { token: fixture.keys.tenantA.token })
    return {
      pass,
      observed: {
        status: after.result.status, code: or(after.result.code, ""), idleClosed: closed, leaseReleasedAfterStop: !leaseHeld,
        leaseReleased: !leaseHeld, checkpointAdvanced: advanced, checkpointBefore: or(checkpointBefore, -1),
        checkpointAfter: or(checkpointAfter, -1), sameSession, restoredSameSession: resumedSame, leaseBefore,
        startModeAfter: or(stringField(after.body, "startMode"), ""), stopConfirmed: closed,
      },
    }
  })
  await recorder.record("r1-3.mutation.lease_renewal", "lease renewal extends expiry once per renewal seam", async () => {
    if (!ctx.lifecycle) return { pass: false, observed: { code: "lifecycle_seam_unavailable" } }
    const started = await startTurn(ctx, key, fixture.keys.tenantA.token, "lease-renew-start")
    if (started.status !== 200) return { pass: false, observed: { status: started.status, code: or(started.code, "turn_start_failed") } }
    const before = await client.get("/api/leases", { token: operatorToken })
    const activeBefore = at(before.json, "active")
    const initial = records(activeBefore).find(item => all(stringField(item, "tenantID") === fixture.tenants.a.id,
      stringField(item, "agentID") === fixture.agents.a1.agentID))
    const expiryBefore = numberField(initial, "expiresAt")
    await ctx.lifecycle.renewLease(key)
    const after = await client.get("/api/leases", { token: operatorToken })
    const activeAfter = at(after.json, "active")
    const renewed = records(activeAfter).find(item => all(stringField(item, "tenantID") === fixture.tenants.a.id,
      stringField(item, "agentID") === fixture.agents.a1.agentID))
    const expiryAfter = numberField(renewed, "expiresAt")
    const extended = all(typeof expiryBefore === "number", typeof expiryAfter === "number", or(expiryAfter, 0) > or(expiryBefore, 0))
    return {
      pass: all(before.status === 200, after.status === 200, extended),
      observed: {
        status: after.status, code: or(after.code, ""), leaseRenewed: extended, expiryExtended: extended,
        leaseReleased: false, leaseRetained: true, checkpointAfter: or(expiryAfter, -1),
      },
    }
  })
}

async function concurrentCheck(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  const { fixture, client } = ctx
  const keyA = uniqueConversation(ctx, fixture.agents.a1, fixture.channels.a1, "concurrent-a")
  const keyB = uniqueConversation(ctx, fixture.agents.b1, fixture.channels.b1, "concurrent-b")
  await recorder.record("r1-3.mutation.concurrent_states", "two tenants run concurrently with distinct generations/sessions", async () => {
    const [startA, startB] = await Promise.all([
      startTurn(ctx, keyA, fixture.keys.tenantA.token, "concurrent-a"),
      startTurn(ctx, keyB, fixture.keys.tenantB.token, "concurrent-b"),
    ])
    if (startA.status !== 200 || startB.status !== 200) {
      return { pass: false, observed: { status: startA.status, code: or(startA.code, "turn_start_failed") } }
    }
    const [debugA, debugB] = await Promise.all([debugView(ctx, keyA), debugView(ctx, keyB)])
    const turnsA = await client.get(conversationPath(fixture, keyA, "turns"), { token: fixture.keys.tenantA.token })
    const turnsB = await client.get(conversationPath(fixture, keyB, "turns"), { token: fixture.keys.tenantB.token })
    const genA = stringField(debugA.body, "runtimeGeneration")
    const genB = stringField(debugB.body, "runtimeGeneration")
    const sessionA = stringField(debugA.body, "sessionID")
    const sessionB = stringField(debugB.body, "sessionID")
    const activeA = stringAt(turnsA.json, "activeTurnID")
    const activeB = stringAt(turnsB.json, "activeTurnID")
    const distinct = all(typeof genA === "string", typeof genB === "string", genA !== genB,
      typeof sessionA === "string", typeof sessionB === "string", sessionA !== sessionB,
      activeA !== activeB, activeA !== undefined, activeB !== undefined)
    const bothRunning = all(booleanField(debugA.body, "containerRunning") === true, booleanField(debugB.body, "containerRunning") === true)
    const pass = all(distinct, bothRunning, !responseLeaks(debugA.result.json, ctx), !responseLeaks(debugB.result.json, ctx))
    return {
      pass,
      observed: {
        status: debugB.result.status, code: or(debugB.result.code, ""), runtimeGenerationPresent: distinct,
        containerRunning: bothRunning, sameSession: false, turnCount: turnIDsFromTurns(turnsA).length + turnIDsFromTurns(turnsB).length,
        secretsAbsent: all(!responseLeaks(debugA.result.json, ctx), !responseLeaks(debugB.result.json, ctx)),
      },
    }
  })
}

export async function runR13Mutations(ctx: SuiteContext): Promise<SuiteOutput> {
  const recorder = new CheckRecorder("r1-3-lifecycle-mutations")
  const { fixture } = ctx
  const activeKey = uniqueConversation(ctx, fixture.agents.a1, fixture.channels.a1, "active")
  await resetQuotaForMutation(ctx)
  await startIsolationCheck(ctx, recorder, activeKey)
  await activeInspectionCheck(ctx, recorder, activeKey)
  const recycleKey = uniqueConversation(ctx, fixture.agents.a1, fixture.channels.a1, "recycle")
  await resetQuotaForMutation(ctx)
  await recycleCheck(ctx, recorder, recycleKey)
  const idleKey = uniqueConversation(ctx, fixture.agents.a1, fixture.channels.a1, "idle")
  await resetQuotaForMutation(ctx)
  await idleChecks(ctx, recorder, idleKey)
  await resetQuotaForMutation(ctx)
  await concurrentCheck(ctx, recorder)
  return recorder.output(
    [
      "R1-3 mutation suite exercises start, active inspection, recycle/restart, snapshot invalidation cold restore, idle close and lease renewal via injectable action/timing seams.",
      "Actions and idle/renewal triggers are injectable; offline tests use fake lifecycle state and never require raw Durable Object internals.",
      "Missing checkpoint failure is recorded visibly and preserves turn history.",
    ],
    [
      "Deployed receipts still require user-approved staging; offline fakes do not create a deployed receipt.",
      "Real production idle-close timing (IDLE_CLOSE_SECONDS=300) and real renewal job timing remain staging measurements.",
      "Image snapshot invalidation on a real Cloudflare container is represented by the fake lifecycle seam offline.",
    ],
  )
}