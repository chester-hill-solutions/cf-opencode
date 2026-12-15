import { CheckRecorder, asRecord, booleanField, conversationPath, numberField, responseLeaks, stringField, type CheckObservation, type SuiteContext, type SuiteOutput } from "./runner"
import type { HttpResult } from "./http"

function safeStreamState(value: unknown): string {
  return typeof value === "string" && /^[A-Za-z0-9 _.:-]{1,48}$/.test(value) ? value : "other"
}

function turnIDFromList(result: HttpResult): string | undefined {
  const body = asRecord(result.json)
  const active = typeof body?.activeTurnID === "string" ? body.activeTurnID : undefined
  if (active) return active
  const turns = body?.turns
  if (!Array.isArray(turns)) return undefined
  for (const item of turns) {
    if (typeof stringField(item, "runtimeGeneration") === "string") return stringField(item, "id")
  }
  for (const item of turns) {
    const id = stringField(item, "id")
    if (id) return id
  }
  return undefined
}

function presentField(body: Record<string, unknown> | undefined, key: string): boolean {
  if (body === undefined) return false
  return Object.hasOwn(body, key)
}

function fieldValue(value: unknown, key: string): unknown {
  const record = asRecord(value)
  return record === undefined ? undefined : record[key]
}

function turnsListPass(input: {
  result: HttpResult
  phase: string | undefined
  queueDepth: number | undefined
  turnItems: unknown[] | undefined
  hasCheckpointField: boolean
  hasSourceRecovery: boolean
  secretsAbsent: boolean
}): boolean {
  const base = input.result.status === 200 && typeof input.phase === "string" && input.queueDepth !== undefined
  return base && input.turnItems !== undefined && input.hasCheckpointField &&
    input.hasSourceRecovery && input.secretsAbsent
}

function turnsListObservation(result: HttpResult, ctx: SuiteContext): CheckObservation {
  const body = asRecord(result.json)
  const phase = stringField(result.json, "phase")
  const queueDepth = numberField(result.json, "queueDepth")
  const turns = fieldValue(body, "turns")
  const turnItems = Array.isArray(turns) ? turns : undefined
  const hasCheckpointField = presentField(body, "checkpointAt")
  const hasSourceRecovery = presentField(body, "sourceRecovery")
  const secretsAbsent = !responseLeaks(result.json, ctx)
  const active = fieldValue(body, "activeTurnID")
  const checkpoint = fieldValue(body, "checkpointAt")
  return {
    pass: turnsListPass({
      result, phase, queueDepth, turnItems, hasCheckpointField, hasSourceRecovery, secretsAbsent,
    }),
    observed: {
      status: result.status, phase: phase ?? "", queueDepth: queueDepth ?? -1,
      activeTurnID: typeof active === "string" ? active : "none",
      checkpointAt: typeof checkpoint === "number" ? checkpoint : "absent",
      secretsAbsent, turnCount: turnItems === undefined ? 0 : turnItems.length,
    },
  }
}

async function turnsListCheck(ctx: SuiteContext, recorder: CheckRecorder, key: string): Promise<string | undefined> {
  let turnID: string | undefined
  await recorder.record("r1-3.conversation.turns_list", "200 turns list with lifecycle fields, no secrets", async () => {
    const result = await ctx.client.get(conversationPath(ctx.fixture, key, "turns"), {
      token: ctx.fixture.keys.tenantA.token,
    })
    turnID = turnIDFromList(result)
    return turnsListObservation(result, ctx)
  })
  return turnID
}

function booleansPresent(values: Array<unknown>): boolean {
  return values.every(value => typeof value === "boolean")
}

function statusBaseOk(result: HttpResult, turn: Record<string, unknown> | undefined, accountingState: string | undefined): boolean {
  return result.status === 200 && turn !== undefined && typeof accountingState === "string"
}

function statusObservation(result: HttpResult, ctx: SuiteContext): CheckObservation {
  const body = asRecord(result.json)
  const turn = asRecord(fieldValue(body, "turn"))
  const recovery = asRecord(fieldValue(turn, "recovery"))
  const cancellation = asRecord(fieldValue(turn, "cancellation"))
  const accounting = asRecord(fieldValue(turn, "accounting"))
  const secretsAbsent = !responseLeaks(result.json, ctx)
  const runtimeGenerationPresent = typeof fieldValue(turn, "runtimeGeneration") === "string" &&
    String(fieldValue(turn, "runtimeGeneration")).length > 0
  const available = booleanField(recovery, "available")
  const restored = booleanField(recovery, "restored")
  const accountingState = stringField(accounting, "state")
  const requested = booleanField(cancellation, "requested")
  const observedStop = booleanField(cancellation, "observedStop")
  const settled = booleanField(cancellation, "settled")
  const flagsOk = booleansPresent([available, restored, requested, observedStop, settled])
  const pass = statusBaseOk(result, turn, accountingState) && flagsOk && secretsAbsent
  return {
    pass,
    observed: {
      status: result.status, runtimeGenerationPresent, available: available ?? false, restored: restored ?? false,
      accountingState: accountingState ?? "", cancellationRequested: requested ?? false,
      cancellationObservedStop: observedStop ?? false,
      cancellationSettled: settled ?? false, secretsAbsent,
    },
  }
}

async function statusCheck(ctx: SuiteContext, recorder: CheckRecorder, turnID: string | undefined, key: string): Promise<void> {
  await recorder.record("r1-3.turn.status_readable", "200 status with generation/recovery/accounting/cancellation", async () => {
    if (!turnID) return { pass: false, observed: { status: 0, code: "no_turn_recorded" } }
    const result = await ctx.client.get(
      conversationPath(ctx.fixture, key, `turns/${encodeURIComponent(turnID)}`),
      { token: ctx.fixture.keys.tenantA.token },
    )
    return statusObservation(result, ctx)
  })
}

function recoveryStable(before: HttpResult, after: HttpResult): boolean {
  const beforeBody = asRecord(before.json)
  const afterBody = asRecord(after.json)
  if (!beforeBody || !afterBody) return false
  const fields = ["phase", "activeTurnID", "queueDepth", "checkpointAt"]
  return fields.every(field => beforeBody[field] === afterBody[field])
}

async function recoveryCheck(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  await recorder.record("r1-3.recovery.passive_read", "operator recovery snapshot stable and passive", async () => {
    const turnsPath = conversationPath(ctx.fixture, ctx.fixture.conversations.b1, "turns")
    const before = await ctx.client.get(turnsPath, { token: ctx.fixture.keys.tenantB.token })
    const result = await ctx.client.get(conversationPath(ctx.fixture, ctx.fixture.conversations.b1, "recovery"), {
      token: ctx.operatorToken,
    })
    const after = await ctx.client.get(turnsPath, { token: ctx.fixture.keys.tenantB.token })
    const snapshotID = stringField(result.json, "snapshotID")
    const actions = asRecord(result.json)?.actions
    const stable = recoveryStable(before, after)
    const secretsAbsent = !responseLeaks(result.json, ctx)
    const pass = result.status === 200 && typeof snapshotID === "string" && snapshotID.length > 0 &&
      Array.isArray(actions) && stable && secretsAbsent
    return {
      pass,
      observed: {
        status: result.status, snapshotID: (snapshotID ?? "").slice(0, 128), actionsPresent: Array.isArray(actions),
        recoveryStable: stable, secretsAbsent,
      },
    }
  })
}

function validStartMode(value: string | undefined): boolean {
  return value === "image" || value === "snapshot" || value === "none"
}

function debugPass(input: {
  status: number
  runtimeGenerationPresent: boolean
  startMode: string | undefined
  snapshot: boolean | undefined
  containerRunning: boolean | undefined
  secretsAbsent: boolean
}): boolean {
  const flags = typeof input.snapshot === "boolean" && typeof input.containerRunning === "boolean"
  return input.status === 200 && input.runtimeGenerationPresent && validStartMode(input.startMode) &&
    flags && input.secretsAbsent
}

async function debugObservation(ctx: SuiteContext, key: string): Promise<CheckObservation> {
  const result = await ctx.client.get(conversationPath(ctx.fixture, key, "debug"), {
    token: ctx.operatorToken,
  })
  const body = asRecord(result.json)
  const startMode = stringField(result.json, "startMode")
  const generation = fieldValue(body, "runtimeGeneration")
  const runtimeGenerationPresent = typeof generation === "string" && generation.length > 0
  const snapshot = booleanField(body, "snapshot")
  const containerRunning = booleanField(body, "containerRunning")
  const secretsAbsent = !responseLeaks(result.json, ctx)
  return {
    pass: debugPass({ status: result.status, runtimeGenerationPresent, startMode, snapshot, containerRunning, secretsAbsent }),
    observed: {
      status: result.status, runtimeGenerationPresent, startMode: startMode ?? "", snapshot: snapshot ?? false,
      containerRunning: containerRunning ?? false, streamState: safeStreamState(fieldValue(body, "streamState")), secretsAbsent,
    },
  }
}

async function debugCheck(ctx: SuiteContext, recorder: CheckRecorder, key: string): Promise<void> {
  await recorder.record("r1-3.debug.readable", "operator debug inspection fields, no secrets", async () => {
    return debugObservation(ctx, key)
  })
}

function distinctGeneration(a: HttpResult, b: HttpResult): boolean {
  const genA = stringField(a.json, "runtimeGeneration")
  const genB = stringField(b.json, "runtimeGeneration")
  if (typeof genA !== "string" || genA.length === 0) return false
  return typeof genB !== "string" || genB.length === 0 || genA !== genB
}

async function runtimeIsolationObservation(ctx: SuiteContext, key: string): Promise<CheckObservation> {
  const a = await ctx.client.get(conversationPath(ctx.fixture, key, "debug"), {
    token: ctx.operatorToken,
  })
  const b = await ctx.client.get(conversationPath(ctx.fixture, ctx.fixture.conversations.b1, "debug"), {
    token: ctx.operatorToken,
  })
  const distinct = distinctGeneration(a, b)
  const secretsAbsent = !responseLeaks(a.json, ctx) && !responseLeaks(b.json, ctx)
  const pass = a.status === 200 && b.status === 200 && distinct && secretsAbsent
  const genA = stringField(a.json, "runtimeGeneration")
  return {
    pass,
    observed: {
      status: b.status, runtimeGenerationPresent: typeof genA === "string" && genA.length > 0,
      secretsAbsent, present: distinct, count: 2,
    },
  }
}

async function runtimeIsolationCheck(ctx: SuiteContext, recorder: CheckRecorder, key: string): Promise<void> {
  await recorder.record("r1-3.runtime.inspection_isolated", "A1/B1 debug readable with distinct generations", async () => {
    return runtimeIsolationObservation(ctx, key)
  })
}

function leasesExpectedOnly(active: unknown, fixture: SuiteContext["fixture"]): boolean {
  const allowedTenants = new Set([fixture.tenants.a.id, fixture.tenants.b.id])
  if (!Array.isArray(active)) return false
  return active.every(item => {
    const tenantID = stringField(item, "tenantID")
    return typeof tenantID === "string" && allowedTenants.has(tenantID)
  })
}

async function operatorViewsCheck(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  await recorder.record("r1-3.inspection.operator_views", "operator leases/limits readable and scoped to fixture", async () => {
    const leases = await ctx.client.get("/api/leases", { token: ctx.operatorToken })
    const limits = await ctx.client.get(
      `/api/limits?tenantID=${ctx.fixture.tenants.a.id}&agentID=${ctx.fixture.agents.a1.agentID}`,
      { token: ctx.operatorToken },
    )
    const active = asRecord(leases.json)?.active
    const expectedOnly = leasesExpectedOnly(active, ctx.fixture)
    const limitsPresent = asRecord(asRecord(limits.json)?.limits) !== undefined
    const secretsAbsent = !responseLeaks(leases.json, ctx) && !responseLeaks(limits.json, ctx)
    const pass = leases.status === 200 && limits.status === 200 && expectedOnly && limitsPresent && secretsAbsent
    return {
      pass,
      observed: {
        status: limits.status, leaseCount: Array.isArray(active) ? active.length : -1,
        leasesExpectedOnly: expectedOnly, limitsPresent, secretsAbsent,
      },
    }
  })
}

export async function runR13(ctx: SuiteContext): Promise<SuiteOutput> {
  const recorder = new CheckRecorder("r1-3-lifecycle")
  const { fixture } = ctx
  const key = `tenant:${fixture.tenants.a.id}:agent:${fixture.agents.a1.agentID}:${fixture.channels.a1}:g1q-${ctx.runID}-r13`
  await ctx.client.post(conversationPath(fixture, key, "messages"), {
    text: fixture.markers.a1, delivery: "queue", idempotencyKey: `g1q-${ctx.runID}-r13-prime`,
  }, { token: fixture.keys.tenantA.token })
  const turnID = await turnsListCheck(ctx, recorder, key)
  await statusCheck(ctx, recorder, turnID, key)
  await recoveryCheck(ctx, recorder)
  await debugCheck(ctx, recorder, key)
  await runtimeIsolationCheck(ctx, recorder, key)
  await operatorViewsCheck(ctx, recorder)
  return recorder.output(
    [
      "R1-3 slice starts a dedicated fixture conversation, then performs public/operator lifecycle inspection reads only.",
      "Container start/recycle, idle close, image+R2 cold restore and lease renewal lifecycle mutations remain follow-up scenarios.",
      "Inspection reads assert absence of generated secrets/markers but are not a full content audit of arbitrary runtime state.",
    ],
    [
      "Deployed receipts still require user-approved staging; offline tests do not create a deployed receipt.",
      "Active-turn and restore timestamps require the staged single-conversation lifecycle scenario.",
    ],
  )
}
