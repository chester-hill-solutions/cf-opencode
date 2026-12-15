import {
  CheckRecorder, asRecord, conversationPath, numberField, quotaFromBody, resolveSeams, stringField,
  waitForPoll, type CheckObservation, type SuiteContext, type SuiteOutput,
} from "./runner"
import { applyQuotaPolicies, deleteAccountQuotaPolicy, insertStagingLease, resetQuotaSeed } from "./seed"
import type { HttpResult } from "./http"

function denied(result: HttpResult, status: number, code: string): boolean {
  return result.status === status && result.code === code
}

function optionalString(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key]
  return typeof value === "string" ? value : undefined
}

function turnIDFrom(result: HttpResult): string | undefined {
  return stringField(asRecord(result.json)?.turn, "id")
}

function blockedFields(blocked: Record<string, unknown> | undefined) {
  return {
    code: optionalString(blocked, "code"),
    limit: optionalString(blocked, "limit"),
    scope: optionalString(blocked, "scope"),
    state: optionalString(blocked, "state"),
  }
}

function blockedFromTurn(body: unknown) {
  const turn = asRecord(asRecord(body)?.turn)
  return {
    ...blockedFields(asRecord(turn?.blocked)),
    stateAccounting: optionalString(asRecord(turn?.accounting), "state"),
  }
}

interface BlockedFields {
  code?: string
  limit?: string
  scope?: string
  state?: string
}

function blockedFromList(body: unknown, turnID: string): BlockedFields {
  const turns = asRecord(body)?.turns
  if (!Array.isArray(turns)) return {}
  const target = turns.map(item => asRecord(item)).find(item => item?.id === turnID)
  return blockedFields(asRecord(target?.blocked))
}

function quotaPass(quota: ReturnType<typeof quotaFromBody>, expectedScope: string, used: number, max: number): boolean {
  return quota.limit === "containers" && quota.scope === expectedScope && quota.used === used && quota.max === max
}

interface CapCheck {
  recorder: CheckRecorder
  checkID: string
  expectedScope: string
  expectedUsed: number
  expectedMax: number
  targetKey: string
  token: string
  setup: () => Promise<void>
}

async function checkCap(ctx: SuiteContext, input: CapCheck): Promise<void> {
  await input.recorder.record(input.checkID, `429 quota_exceeded containers scope=${input.expectedScope}`, async () => {
    await input.setup()
    const refused = await ctx.client.post(
      conversationPath(ctx.fixture, input.targetKey, "messages"),
      { text: ctx.fixture.markers.a1, delivery: "queue" },
      { token: input.token },
    )
    const quota = quotaFromBody(refused.json)
    const pass = refused.status === 429 && refused.code === "quota_exceeded" &&
      quotaPass(quota, input.expectedScope, input.expectedUsed, input.expectedMax)
    return {
      pass,
      observed: {
        status: refused.status, code: refused.code ?? "", limit: quota.limit ?? "", scope: quota.scope ?? "",
        used: quota.used ?? -1, max: quota.max ?? -1, retryAfterPresent: refused.headers.retryAfter !== null,
      },
    }
  })
}

function noTurnCreated(turns: HttpResult, activeTurnID: unknown, items: unknown): boolean {
  if (turns.status !== 200 || activeTurnID !== null) return false
  return Array.isArray(items) && items.length === 0
}

function zeroReservedHold(limits: HttpResult, reserved: number | undefined): boolean {
  return limits.status === 200 && reserved === 0
}

async function noTurnOrHoldObservation(ctx: SuiteContext): Promise<CheckObservation> {
  const { fixture, client } = ctx
  const turns = await client.get(conversationPath(fixture, fixture.conversations.a1, "turns"), {
    token: fixture.keys.tenantA.token,
  })
  const turnList = asRecord(turns.json)
  const activeTurnID = turnList?.activeTurnID ?? null
  const limits = await client.get(
    `/api/limits?tenantID=${fixture.tenants.a.id}&agentID=${fixture.agents.a1.agentID}`,
    { token: ctx.operatorToken },
  )
  const usageUSD = asRecord(asRecord(asRecord(limits.json)?.limits)?.usage_usd)
  const reserved = numberField(usageUSD, "reservedUSD")
  const noTurn = noTurnCreated(turns, activeTurnID, turnList?.turns)
  const noHold = zeroReservedHold(limits, reserved)
  return {
    pass: noTurn && noHold,
    observed: { status: limits.status, noTurnCreated: noTurn, noHoldCreated: noHold },
  }
}

async function capChecks(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  const { fixture, db } = ctx
  await checkCap(ctx, {
    recorder, checkID: "r1-8.caps.agent_scope", expectedScope: "agent", expectedUsed: 1, expectedMax: 1,
    targetKey: fixture.conversations.a1, token: fixture.keys.tenantA.token,
    setup: async () => {
      await resetQuotaSeed(db)
      await applyQuotaPolicies(db, {
        account: { maxContainers: 4 },
        tenants: [{ tenantID: fixture.tenants.a.id, maxContainers: 2 }, { tenantID: fixture.tenants.b.id, maxContainers: 2 }],
        agents: [{ tenantID: fixture.tenants.a.id, agentID: fixture.agents.a1.agentID, maxContainers: 1 }],
      })
      await insertStagingLease(db, {
        leaseID: `${ctx.runID}-agent-slot`, tenantID: fixture.tenants.a.id, agentID: fixture.agents.a1.agentID,
      })
    },
  })
  await recorder.record("r1-8.admission.no_turn_or_hold", "no turn and zero USD hold after refusal", async () => {
    return noTurnOrHoldObservation(ctx)
  })
  await checkCap(ctx, {
    recorder, checkID: "r1-8.caps.tenant_scope", expectedScope: "tenant", expectedUsed: 2, expectedMax: 2,
    targetKey: fixture.conversations.a2, token: fixture.keys.tenantA.token,
    setup: async () => {
      await resetQuotaSeed(db)
      await applyQuotaPolicies(db, {
        account: { maxContainers: 4 },
        tenants: [{ tenantID: fixture.tenants.a.id, maxContainers: 2 }, { tenantID: fixture.tenants.b.id, maxContainers: 2 }],
      })
      for (const index of [1, 2]) {
        await insertStagingLease(db, {
          leaseID: `${ctx.runID}-tenant-slot-${index}`, tenantID: fixture.tenants.a.id, agentID: fixture.agents.a1.agentID,
        })
      }
    },
  })
  await checkCap(ctx, {
    recorder, checkID: "r1-8.caps.account_scope", expectedScope: "account", expectedUsed: 2, expectedMax: 2,
    targetKey: fixture.conversations.b1, token: fixture.keys.tenantB.token,
    setup: async () => {
      await resetQuotaSeed(db)
      await applyQuotaPolicies(db, {
        account: { maxContainers: 2 },
        tenants: [{ tenantID: fixture.tenants.a.id, maxContainers: 2 }, { tenantID: fixture.tenants.b.id, maxContainers: 2 }],
      })
      await insertStagingLease(db, {
        leaseID: `${ctx.runID}-account-a`, tenantID: fixture.tenants.a.id, agentID: fixture.agents.a1.agentID,
      })
      await insertStagingLease(db, {
        leaseID: `${ctx.runID}-account-b`, tenantID: fixture.tenants.b.id, agentID: fixture.agents.b1.agentID,
      })
    },
  })
}

function containerBandsMatch(containers: Record<string, unknown> | undefined): boolean {
  const agentBand = asRecord(containers?.agent)
  const tenantBand = asRecord(containers?.tenant)
  const accountBand = asRecord(containers?.account)
  return numberField(agentBand, "used") === 1 && numberField(agentBand, "limit") === 1 &&
    numberField(tenantBand, "used") === 1 && numberField(tenantBand, "limit") === 2 &&
    numberField(accountBand, "limit") === 4
}

function projectionDimensions(view: Record<string, unknown> | undefined): boolean {
  return asRecord(view?.containers) !== undefined && asRecord(view?.container_minutes) !== undefined &&
    asRecord(view?.storage) !== undefined && asRecord(view?.usage_usd) !== undefined
}

function projectionObservation(
  limits: HttpResult, usage: HttpResult, operatorLimits: HttpResult,
): CheckObservation {
  const view = asRecord(asRecord(limits.json)?.limits)
  const usageLimits = asRecord(asRecord(usage.json)?.limits)
  const projectionMatches = containerBandsMatch(asRecord(view?.containers)) && projectionDimensions(view)
  const pass = limits.status === 200 && usage.status === 200 && operatorLimits.status === 200 &&
    projectionMatches && usageLimits !== undefined
  return {
    pass,
    observed: {
      status: limits.status, limitsPresent: view !== undefined, usageLimitsPresent: usageLimits !== undefined,
      projectionMatches, count: 3,
    },
  }
}

async function projectionChecks(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  const { fixture, db, client, operatorToken } = ctx
  await resetQuotaSeed(db)
  await applyQuotaPolicies(db, {
    account: { maxContainers: 4 },
    tenants: [{
      tenantID: fixture.tenants.a.id, maxContainers: 2, containerMinutesDaily: 30,
      storageBytes: 100_000, storageObjects: 10, usageUSDaily: 1.5,
    }],
    agents: [{ tenantID: fixture.tenants.a.id, agentID: fixture.agents.a1.agentID, maxContainers: 1 }],
  })
  await insertStagingLease(db, {
    leaseID: `${ctx.runID}-projection-slot`, tenantID: fixture.tenants.a.id, agentID: fixture.agents.a1.agentID,
  })
  await recorder.record("r1-8.limits.projection", "200 limits/usage projections with named dimensions", async () => {
    const limits = await client.get("/api/limits", { token: fixture.keys.tenantA.token })
    const usage = await client.get("/api/usage", { token: fixture.keys.agentA1.token })
    const operatorLimits = await client.get(
      `/api/limits?tenantID=${fixture.tenants.a.id}&agentID=${fixture.agents.a1.agentID}`,
      { token: operatorToken },
    )
    return projectionObservation(limits, usage, operatorLimits)
  })
}

async function failClosedObservation(ctx: SuiteContext): Promise<CheckObservation> {
  const { fixture, db, client } = ctx
  await resetQuotaSeed(db)
  await applyQuotaPolicies(db, {
    account: { maxContainers: 4 },
    tenants: [{ tenantID: fixture.tenants.a.id, maxContainers: 2 }],
  })
  await deleteAccountQuotaPolicy(db)
  try {
    const admission = await client.post(
      conversationPath(fixture, fixture.conversations.a1, "messages"),
      { text: fixture.markers.a1, delivery: "queue" },
      { token: fixture.keys.tenantA.token },
    )
    const limits = await client.get("/api/limits", { token: fixture.keys.tenantA.token })
    const leases = await client.get("/api/leases", { token: ctx.operatorToken })
    const active = asRecord(leases.json)?.active
    const leaseCount = Array.isArray(active) ? active.length : -1
    const pass = denied(admission, 503, "quota_unavailable") && denied(limits, 503, "quota_unavailable") &&
      leases.status === 200 && leaseCount === 0
    return {
      pass,
      observed: {
        status: admission.status, code: admission.code ?? "", failedClosed: pass, leaseCount: Math.max(0, leaseCount),
      },
    }
  } finally {
    await applyQuotaPolicies(db, { account: { maxContainers: 4 } })
  }
}

async function failClosedChecks(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  await recorder.record("r1-8.failclosed.missing_policy", "503 quota_unavailable on admission/limits, no lease", async () => {
    return failClosedObservation(ctx)
  })
}

interface QueuedStart {
  queued: HttpResult
  queuedTurnID: string
  firstTurnID?: string
}

async function startQueuedTurn(ctx: SuiteContext): Promise<QueuedStart | CheckObservation> {
  const { fixture, client } = ctx
  const path = conversationPath(fixture, fixture.conversations.a1, "messages")
  const first = await client.post(path, {
    text: fixture.markers.a1, delivery: "queue", idempotencyKey: `g1q-${ctx.runID}-q1`,
  }, { token: fixture.keys.tenantA.token })
  if (!first.ok) return { pass: false, observed: { status: first.status, code: first.code ?? "first_turn_failed" } }
  const queued = await client.post(path, {
    text: fixture.markers.a2, delivery: "queue", idempotencyKey: `g1q-${ctx.runID}-q2`,
  }, { token: fixture.keys.tenantA.token })
  const queuedTurnID = turnIDFrom(queued)
  if (queued.status !== 202 || asRecord(queued.json)?.queued !== true || !queuedTurnID) {
    return {
      pass: false,
      observed: { status: queued.status, code: queued.code ?? "queue_not_accepted", acceptedStatus: 202 },
    }
  }
  const firstTurnID = turnIDFrom(first)
  return { queued, queuedTurnID, ...(firstTurnID ? { firstTurnID } : {}) }
}

async function saturateQueuedTenant(ctx: SuiteContext): Promise<void> {
  const { fixture, db } = ctx
  await insertStagingLease(db, {
    leaseID: `${ctx.runID}-queue-blocker`, tenantID: fixture.tenants.a.id, agentID: fixture.agents.a2.agentID,
  })
  await applyQuotaPolicies(db, {
    account: { maxContainers: 4 },
    tenants: [{ tenantID: fixture.tenants.a.id, maxContainers: 1 }],
  })
}

function queuedBlockedPass(blocked: ReturnType<typeof blockedFromTurn>, listBlocked: ReturnType<typeof blockedFromList>, list: HttpResult): boolean {
  const turnOk = blocked.code === "quota_exceeded" && blocked.limit === "containers" &&
    blocked.scope === "tenant" && blocked.state === "blocked"
  const listOk = listBlocked.state === "blocked" && asRecord(list.json)?.queueDepth !== undefined
  return turnOk && listOk
}

async function queueBlockedObservation(ctx: SuiteContext): Promise<CheckObservation> {
  const { fixture, db, client } = ctx
  const seams = resolveSeams(ctx)
  await resetQuotaSeed(db)
  await applyQuotaPolicies(db, {
    account: { maxContainers: 4 },
    tenants: [{ tenantID: fixture.tenants.a.id, maxContainers: 2 }],
  })
  const started = await startQueuedTurn(ctx)
  if ("pass" in started) return started
  await saturateQueuedTenant(ctx)
  if (started.firstTurnID) {
    await client.post(conversationPath(
      fixture, fixture.conversations.a1, `turns/${encodeURIComponent(started.firstTurnID)}/cancel`,
    ), {}, { token: fixture.keys.tenantA.token })
  }
  const turnPath = conversationPath(
    fixture, fixture.conversations.a1, `turns/${encodeURIComponent(started.queuedTurnID)}`,
  )
  const poll = await waitForPoll(seams, seams.queueBlockedMaxWaitMs, seams.queueBlockedPollMs, async () => {
    const status = await client.get(turnPath, { token: fixture.keys.tenantA.token })
    const blocked = blockedFromTurn(status.json)
    return { done: blocked.state === "blocked" && blocked.code === "quota_exceeded", value: { status, blocked } }
  })
  if (!poll.done || !poll.value) {
    return {
      pass: false,
      observed: { status: started.queued.status, queuedStatus: 202, blockedVisible: false, persisted: false },
      counts: { polls: poll.polls },
    }
  }
  const list = await client.get(conversationPath(fixture, fixture.conversations.a1, "turns"), {
    token: fixture.keys.tenantA.token,
  })
  const listBlocked = blockedFromList(list.json, started.queuedTurnID)
  const blocked = poll.value.blocked
  return {
    pass: queuedBlockedPass(blocked, listBlocked, list),
    observed: {
      status: poll.value.status.status, queuedStatus: 202, blockedCode: blocked.code ?? "",
      blockedLimit: blocked.limit ?? "", blockedScope: blocked.scope ?? "", blockedState: blocked.state ?? "",
      blockedVisible: listBlocked.state === "blocked", persisted: listBlocked.state === "blocked",
      queueDepth: numberField(asRecord(list.json), "queueDepth") ?? -1,
    },
    counts: { polls: poll.polls },
  }
}

async function queueBlockedCheck(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  await recorder.record("r1-8.queue.blocked", "202 queued then blocked state persisted", async () => {
    return queueBlockedObservation(ctx)
  })
}

function leaseActiveFor(leases: HttpResult, fixture: SuiteContext["fixture"], agentID: string): boolean {
  const active = asRecord(leases.json)?.active
  if (!Array.isArray(active)) return false
  return active.some(item => stringField(item, "tenantID") === fixture.tenants.a.id &&
    stringField(item, "agentID") === agentID)
}

interface LeaseStart {
  turnID: string
  status: number
}

async function startLeaseTurn(ctx: SuiteContext): Promise<LeaseStart | CheckObservation> {
  const { fixture, db, client } = ctx
  await resetQuotaSeed(db)
  await applyQuotaPolicies(db, {
    account: { maxContainers: 4 },
    tenants: [{ tenantID: fixture.tenants.a.id, maxContainers: 2 }],
    agents: [{ tenantID: fixture.tenants.a.id, agentID: fixture.agents.a1.agentID, maxContainers: 2 }],
  })
  const started = await client.post(
    conversationPath(fixture, fixture.conversations.a2, "messages"),
    { text: fixture.markers.a2, delivery: "queue", idempotencyKey: `g1q-${ctx.runID}-lease` },
    { token: fixture.keys.tenantA.token },
  )
  const turnID = turnIDFrom(started)
  if (!started.ok || !turnID) {
    return { pass: false, observed: { status: started.status, code: started.code ?? "turn_start_failed" } }
  }
  return { turnID, status: started.status }
}

async function waitForActiveLease(ctx: SuiteContext): Promise<{ done: boolean; polls: number }> {
  const seams = resolveSeams(ctx)
  return waitForPoll(seams, seams.turnWaitMaxMs, seams.turnWaitPollMs, async () => {
    const leases = await ctx.client.get("/api/leases", { token: ctx.operatorToken })
    const held = leaseActiveFor(leases, ctx.fixture, ctx.fixture.agents.a2.agentID)
    return { done: held, value: held }
  })
}

async function lowerLeaseCap(ctx: SuiteContext): Promise<void> {
  const { fixture, db } = ctx
  await applyQuotaPolicies(db, {
    account: { maxContainers: 4 },
    tenants: [{ tenantID: fixture.tenants.a.id, maxContainers: 1 }],
    agents: [{ tenantID: fixture.tenants.a.id, agentID: fixture.agents.a1.agentID, maxContainers: 2 }],
  })
}

function leaseStopPass(input: {
  blocked: ReturnType<typeof blockedFromTurn>
  leaseStillActive: boolean
}): boolean {
  const named = input.blocked.code === "quota_exceeded" && input.blocked.limit === "containers" &&
    input.blocked.scope === "tenant" && input.blocked.state === "stopped"
  return named && !input.leaseStillActive && input.blocked.stateAccounting === "held"
}

async function leaseRenewalObservation(ctx: SuiteContext): Promise<CheckObservation> {
  const { fixture, client } = ctx
  const seams = resolveSeams(ctx)
  const started = await startLeaseTurn(ctx)
  if ("pass" in started) return started
  const leasePoll = await waitForActiveLease(ctx)
  if (!leasePoll.done) {
    return {
      pass: false,
      observed: { status: started.status, leaseRetained: true, leaseReleased: false, stopConfirmed: false },
      counts: { polls: leasePoll.polls },
    }
  }
  await insertStagingLease(ctx.db, {
    leaseID: `${ctx.runID}-lease-cap-extra`, tenantID: fixture.tenants.a.id, agentID: fixture.agents.a1.agentID,
  })
  await lowerLeaseCap(ctx)
  const turnPath = conversationPath(fixture, fixture.conversations.a2, `turns/${encodeURIComponent(started.turnID)}`)
  const stopPoll = await waitForPoll(seams, seams.leaseRenewalMaxWaitMs, seams.leaseRenewalPollMs, async () => {
    const status = await client.get(turnPath, { token: fixture.keys.tenantA.token })
    const blocked = blockedFromTurn(status.json)
    return { done: blocked.state === "stopped" && blocked.code === "quota_exceeded", value: { status, blocked } }
  })
  if (!stopPoll.done || !stopPoll.value) {
    return {
      pass: false,
      observed: { status: started.status, leaseRetained: true, leaseReleased: false, stopConfirmed: false },
      counts: { polls: leasePoll.polls + stopPoll.polls },
    }
  }
  const leases = await client.get("/api/leases", { token: ctx.operatorToken })
  const leaseStillActive = leaseActiveFor(leases, fixture, fixture.agents.a2.agentID)
  const blocked = stopPoll.value.blocked
  const holdRetained = blocked.stateAccounting === "held"
  const pass = leaseStopPass({ blocked, leaseStillActive })
  return {
    pass,
    observed: {
      status: stopPoll.value.status.status, blockedCode: blocked.code ?? "", blockedLimit: blocked.limit ?? "",
      blockedScope: blocked.scope ?? "", blockedState: blocked.state ?? "",
      leaseReleased: !leaseStillActive, leaseRetained: leaseStillActive, holdRetained,
      stopConfirmed: blocked.state === "stopped",
    },
    counts: { polls: leasePoll.polls + stopPoll.polls },
  }
}

async function leaseRenewalStopCheck(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  await recorder.record("r1-8.lease.renewal_stop", "confirmed stop, lease released, hold retained", async () => {
    return leaseRenewalObservation(ctx)
  })
}

export async function runR18(ctx: SuiteContext): Promise<SuiteOutput> {
  const recorder = new CheckRecorder("r1-8-quota")
  await capChecks(ctx, recorder)
  await projectionChecks(ctx, recorder)
  await failClosedChecks(ctx, recorder)
  await queueBlockedCheck(ctx, recorder)
  await leaseRenewalStopCheck(ctx, recorder)
  return recorder.output(
    [
      "Quota USD is an admission ceiling over reported usage plus holds, not a provider hard spend cap; reported spend may lag and an estimate is not a spend ceiling.",
      "Cap refusal uses staging D1 lease rows for deterministic occupancy without starting extra containers.",
      "Storage byte/object write refusal, container-minute metering, alerts delivery and unconfirmed lease-stop retry paths are documented follow-ups.",
      "Lease renewal stop waits for the real renewal job via the injectable timing seam; staging polling can take up to the lease half-life.",
    ],
    [
      "Deployed receipts still require user-approved staging; offline tests do not create a deployed receipt.",
      "External alert delivery is not qualified by this offline core slice.",
    ],
  )
}
