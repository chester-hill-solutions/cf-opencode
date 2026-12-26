import {
  CheckRecorder, all, asRecord, at, booleanField, conversationPath, numberField, or, quotaFromBody,
  resolveSeams, stringField, waitForPoll,
  type CheckObservation, type SuiteContext, type SuiteOutput,
} from "./runner"
import { applyQuotaPolicies, deleteAccountQuotaPolicy, insertStagingLease, resetQuotaSeed } from "./seed"
import type { HttpResult } from "./http"
import {
  DEPLOYED_FAULT_RESIDUAL, QUEUED_MODEL, checkKey, ensureLimits, insertInterval, insertStorageObject, insertUsage,
  minutesLimitsMatch, readLimits, readMetrics, storageLimitsMatch, usageLimitsMatch,
  waitForMetric,
} from "./r1-8-extended-fixtures"

function denied(result: HttpResult, status: number, code: string): boolean {
  return result.status === status && result.code === code
}

function uniqueConversation(ctx: SuiteContext, agent: { tenantID: string; agentID: string }, channel: string, suffix: string): string {
  return `tenant:${agent.tenantID}:agent:${agent.agentID}:${channel}:g1q-${ctx.runID}-${suffix}`
}

async function activeLeaseCount(ctx: SuiteContext): Promise<number> {
  const db = ctx.db as unknown as { activeLeases?: (now?: number) => unknown[] }
  if (typeof db.activeLeases === "function") return db.activeLeases().length
  const rows = await ctx.db.prepare("SELECT lease_id FROM quota_leases WHERE expires_at > ?1").bind(Date.now()).all()
  return rows.results.length
}

async function resetPolicies(ctx: SuiteContext,
  tenantAStorage?: { bytes?: number | null; objects?: number | null; minutes?: number | null; usd?: number | null }): Promise<void> {
  const { fixture, db } = ctx
  await resetQuotaSeed(db)
  await applyQuotaPolicies(db, {
    account: { maxContainers: 4 },
    tenants: [
      {
        tenantID: fixture.tenants.a.id, maxContainers: 2,
        containerMinutesDaily: tenantAStorage === undefined ? null : or(tenantAStorage.minutes, null),
        storageBytes: tenantAStorage === undefined ? null : or(tenantAStorage.bytes, null),
        storageObjects: tenantAStorage === undefined ? null : or(tenantAStorage.objects, null),
        usageUSDaily: tenantAStorage === undefined ? null : or(tenantAStorage.usd, null),
      },
      { tenantID: fixture.tenants.b.id, maxContainers: 2 },
    ],
  })
}

function noActiveTurn(turns: HttpResult): boolean {
  const active = at(turns.json, "activeTurnID")
  return all(turns.status === 200, active === null)
}

function quotaRecord(result: HttpResult): Record<string, unknown> | undefined {
  return asRecord(at(result.json, "quota"))
}

function projectionFailure(status: number | undefined): CheckObservation {
  return { pass: false, observed: { code: "seed_projection_unavailable", status: or(status, -1) } }
}

async function storageRefusalCheck(ctx: SuiteContext, recorder: CheckRecorder, input: {
  checkID: string; expected: string; suffix: string; metric: "bytes" | "objects"
  policy: { bytes: number; objects: number }; seedBytes: number; expectedUsed: number; expectedMax: number
}): Promise<void> {
  const { fixture, client } = ctx
  await recorder.record(input.checkID, input.expected, async () => {
    const conv = uniqueConversation(ctx, fixture.agents.a1, fixture.channels.a1, input.suffix)
    const objectKey = `workspaces/${conv}/source-seeded-${input.metric}.patch`
    const expectedStorage = {
      usedBytes: input.seedBytes, limitBytes: input.policy.bytes, usedObjects: 1, limitObjects: input.policy.objects,
    }
    const projection = await ensureLimits({
      ctx, tenantID: fixture.tenants.a.id, agentID: fixture.agents.a1.agentID,
      predicate: limits => storageLimitsMatch(limits, expectedStorage),
      apply: async () => {
        await resetPolicies(ctx, { bytes: input.policy.bytes, objects: input.policy.objects })
        await insertStorageObject(ctx, {
          key: objectKey, tenantID: fixture.tenants.a.id, agentID: fixture.agents.a1.agentID, bytes: input.seedBytes,
        })
      },
    })
    if (!projection.ok) return projectionFailure(projection.status)

    const prefix = `workspaces/${conv}/`
    const beforeR2 = ctx.r2 === undefined ? undefined : await ctx.r2.list(prefix)
    const refused = await client.post(conversationPath(fixture, conv, "messages"), {
      text: fixture.markers.a1, delivery: "queue", idempotencyKey: checkKey(ctx, `storage-${input.metric}`),
    }, { token: fixture.keys.tenantA.token })
    const afterR2 = ctx.r2 === undefined ? undefined : await ctx.r2.list(prefix)
    const afterLimits = await readLimits(ctx, fixture.tenants.a.id, fixture.agents.a1.agentID)
    const turns = await client.get(conversationPath(fixture, conv, "turns"), { token: fixture.keys.tenantA.token })
    const quota = quotaFromBody(refused.json)
    const metric = stringField(quotaRecord(refused), "metric")
    const rejected = await waitForMetric(ctx, "quota.rejected.storage", 1)
    const refusal = all(denied(refused, 429, "quota_exceeded"), quota.limit === "storage", quota.scope === "tenant",
      quota.used === input.expectedUsed, quota.max === input.expectedMax, metric === input.metric)
    const preserved = all(ctx.r2 !== undefined, JSON.stringify(beforeR2) === JSON.stringify(afterR2),
      storageLimitsMatch(afterLimits.limits ?? {}, expectedStorage), noActiveTurn(turns))
    return {
      pass: all(projection.ok, refusal, preserved, rejected.matched),
      observed: {
        status: refused.status, code: or(refused.code, ""), limit: or(quota.limit, ""), scope: or(quota.scope, ""),
        used: or(quota.used, -1), max: or(quota.max, -1), metric: or(metric, ""), quotaMetric: or(metric, ""),
        storageRefused: refusal, priorArchiveIntact: preserved, metricMatched: rejected.matched,
        residual: "Deployed staging seeds quota_storage_objects rows and uses real admission preflight; " +
          "the warm source-checkpoint write-refusal route requires a bound repository and is covered by offline/product tests.",
      },
      counts: { requests: 3, objects: afterR2?.length ?? 0 },
    }
  })
}

async function storageChecks(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  await storageRefusalCheck(ctx, recorder, {
    checkID: "r1-8.storage.bytes_refusal",
    expected: "429 storage metric=bytes admission refusal; seeded prior storage and R2 unchanged",
    suffix: "storage-bytes", metric: "bytes", policy: { bytes: 60, objects: 10 }, seedBytes: 60,
    expectedUsed: 60, expectedMax: 60,
  })
  await storageRefusalCheck(ctx, recorder, {
    checkID: "r1-8.storage.objects_refusal",
    expected: "429 storage metric=objects admission refusal; seeded prior storage and R2 unchanged",
    suffix: "storage-objects", metric: "objects", policy: { bytes: 1000, objects: 1 }, seedBytes: 20,
    expectedUsed: 1, expectedMax: 1,
  })
}

async function minutesCheck(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  const { fixture, client } = ctx
  await recorder.record("r1-8.minutes.ceiling", "daily container-minute ceiling refuses with UTC retryAt; other tenant isolated", async () => {
    const projection = await ensureLimits({
      ctx, tenantID: fixture.tenants.a.id, agentID: fixture.agents.a1.agentID,
      predicate: limits => minutesLimitsMatch(limits, { usedMs: 120_000, limitMinutes: 1 }),
      apply: async () => {
        await resetPolicies(ctx, { minutes: 1 })
        await insertInterval(ctx, {
          id: `g1q-${ctx.runID}-minutes-1`, tenantID: fixture.tenants.a.id, agentID: fixture.agents.a1.agentID, minutes: 2,
        })
      },
    })
    if (!projection.ok) return projectionFailure(projection.status)
    const conv = uniqueConversation(ctx, fixture.agents.a1, fixture.channels.a1, "minutes")
    const refused = await client.post(conversationPath(fixture, conv, "messages"), {
      text: fixture.markers.a1, delivery: "queue", idempotencyKey: checkKey(ctx, "minutes"),
    }, { token: fixture.keys.tenantA.token })
    const quota = quotaFromBody(refused.json)
    const retryAt = stringField(quotaRecord(refused), "retryAt")
    const limitsA = await readLimits(ctx, fixture.tenants.a.id, fixture.agents.a1.agentID)
    const limitsB = await readLimits(ctx, fixture.tenants.b.id, fixture.agents.b1.agentID)
    const minutesA = asRecord(at(limitsA.limits, "container_minutes"))
    const minutesB = asRecord(at(limitsB.limits, "container_minutes"))
    const exhausted = all(denied(refused, 429, "quota_exceeded"), quota.limit === "container_minutes",
      quota.scope === "tenant", quota.max === 1, or(quota.used, 0) >= 2, typeof retryAt === "string",
      refused.headers.retryAfter !== null)
    const isolated = all(numberField(minutesB, "usedMinutes") === 0, at(minutesB, "limitMinutes") === null)
    const metered = all(numberField(minutesA, "usedMinutes") === 2, numberField(minutesA, "limitMinutes") === 1,
      numberField(minutesA, "usedMs") === 120_000)
    return {
      pass: all(projection.ok, exhausted, isolated, metered),
      observed: {
        status: refused.status, code: or(refused.code, ""), limit: or(quota.limit, ""), scope: or(quota.scope, ""),
        used: or(quota.used, -1), max: or(quota.max, -1), retryAt: or(retryAt, ""),
        retryAfterPresent: refused.headers.retryAfter !== null,
        minutesExhausted: exhausted, minutesMetered: numberField(minutesA, "usedMs") === 120_000,
        tenantIsolated: isolated,
      },
      counts: { requests: 3 },
    }
  })
}

async function usdChecks(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  const { fixture, client, operatorToken } = ctx
  await recorder.record("r1-8.usd.admission_ceiling", "429 usage_usd tenant admission ceiling; caveat recorded", async () => {
    const projection = await ensureLimits({
      ctx, tenantID: fixture.tenants.b.id, agentID: fixture.agents.b1.agentID,
      predicate: limits => usageLimitsMatch(limits, { actualUSD: 0.2, limitUSD: 0.25, reservedUSD: 0 }),
      apply: async () => {
        await resetPolicies(ctx)
        await applyQuotaPolicies(ctx.db, {
          account: { maxContainers: 4 },
          tenants: [
            { tenantID: fixture.tenants.b.id, maxContainers: 2, usageUSDaily: 0.25 },
            { tenantID: fixture.tenants.a.id, maxContainers: 2, usageUSDaily: 1 },
          ],
        })
        await insertUsage(ctx, { tenantID: fixture.tenants.b.id, agentID: fixture.agents.b1.agentID, actualUSD: 0.2 })
      },
    })
    if (!projection.ok) return projectionFailure(projection.status)
    const conv = uniqueConversation(ctx, fixture.agents.b1, fixture.channels.b1, "usd")
    const refused = await client.post(conversationPath(fixture, conv, "messages"), {
      text: fixture.markers.b1, delivery: "queue", idempotencyKey: checkKey(ctx, "usd"),
    }, { token: fixture.keys.tenantB.token })
    const quota = quotaFromBody(refused.json)
    const turns = await client.get(conversationPath(fixture, conv, "turns"), { token: fixture.keys.tenantB.token })
    const limits = await client.get(`/api/limits?tenantID=${fixture.tenants.b.id}&agentID=${fixture.agents.b1.agentID}`, { token: operatorToken })
    const usage = asRecord(at(asRecord(at(limits.json, "limits")), "usage_usd"))
    const ceiling = all(denied(refused, 429, "quota_exceeded"), quota.limit === "usage_usd", quota.scope === "tenant",
      quota.max === 0.25, or(quota.used, 0) > 0.25, noActiveTurn(turns))
    const projected = all(numberField(usage, "actualUSD") === 0.2, numberField(usage, "limitUSD") === 0.25,
      numberField(usage, "reservedUSD") === 0)
    return {
      pass: all(projection.ok, ceiling, projected),
      observed: {
        status: refused.status, code: or(refused.code, ""), limit: or(quota.limit, ""), scope: or(quota.scope, ""),
        used: or(quota.used, -1), max: or(quota.max, -1), retryAfterPresent: refused.headers.retryAfter !== null,
        admissionCeilingCaveat: true, noHoldCreated: projected, noTurnCreated: noActiveTurn(turns),
        expected: "admission ceiling over reported usage plus holds, not a provider hard spend cap",
        residual: "reported spend may lag; estimate is not a spend ceiling; seeded quota_usage_daily row on disposable staging",
      },
    }
  })
  await recorder.record("r1-8.usd.unknown_blocker", "unknown usage cost blocks admission instead of free headroom", async () => {
    const projection = await ensureLimits({
      ctx, tenantID: fixture.tenants.a.id, agentID: fixture.agents.a1.agentID,
      predicate: limits => usageLimitsMatch(limits, { actualUSD: 3, limitUSD: 5, unknown: true }),
      apply: async () => {
        await resetPolicies(ctx, { usd: 5 })
        await insertUsage(ctx, {
          tenantID: fixture.tenants.a.id, agentID: fixture.agents.a1.agentID, actualUSD: 3, unknown: true, sources: ["provider-call-1"],
        })
      },
    })
    if (!projection.ok) return projectionFailure(projection.status)
    const conv = uniqueConversation(ctx, fixture.agents.a1, fixture.channels.a1, "usd-unknown")
    const refused = await client.post(conversationPath(fixture, conv, "messages"), {
      text: fixture.markers.a1, delivery: "queue", idempotencyKey: checkKey(ctx, "usd-unknown"),
    }, { token: fixture.keys.tenantA.token })
    const quotaRecordValue = quotaRecord(refused)
    const quota = quotaFromBody(refused.json)
    const unknown = booleanField(quotaRecordValue, "unknown") === true
    const sources = at(quotaRecordValue, "unknownSourceIDs")
    const blocker = all(denied(refused, 429, "quota_exceeded"), quota.limit === "usage_usd", quota.scope === "tenant",
      unknown, Array.isArray(sources), Array.isArray(sources) && sources.includes("provider-call-1"))
    const limits = await client.get(`/api/limits?tenantID=${fixture.tenants.a.id}&agentID=${fixture.agents.a1.agentID}`, { token: operatorToken })
    const usage = asRecord(at(asRecord(at(limits.json, "limits")), "usage_usd"))
    const turns = await client.get(conversationPath(fixture, conv, "turns"), { token: fixture.keys.tenantA.token })
    const pass = all(projection.ok, blocker, booleanField(usage, "unknown") === true, noActiveTurn(turns))
    return {
      pass,
      observed: {
        status: refused.status, code: or(refused.code, ""), limit: or(quota.limit, ""), scope: or(quota.scope, ""),
        unknownUsageBlocker: blocker, noTurnCreated: noActiveTurn(turns), failedClosed: blocker,
        expected: "unknown usage cost is a blocker under a tenant ceiling",
        residual: "unknown usage is never treated as zero; USD admission ceiling is not a provider spend cap",
      },
    }
  })
}

async function queueCheck(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  const { fixture, client, db } = ctx
  await recorder.record("r1-8.queue.retry_metadata", "queued dequeue blocked keeps retryAt metadata; runs after reset", async () => {
    await resetPolicies(ctx)
    const conv = uniqueConversation(ctx, fixture.agents.a1, fixture.channels.a1, "queue-meta")
    await insertStagingLease(db, {
      leaseID: `${ctx.runID}-queue-hold`, tenantID: fixture.tenants.a.id, agentID: fixture.agents.a1.agentID,
    })
    const queued = await client.post(conversationPath(fixture, conv, "messages"), {
      text: fixture.markers.a2, delivery: "queue", idempotencyKey: checkKey(ctx, "qm-1"), model: QUEUED_MODEL,
    }, { token: fixture.keys.tenantA.token })
    const queuedTurnID = stringField(asRecord(at(queued.json, "turn")), "id")
    if (!queuedTurnID) return { pass: false, observed: { status: queued.status, code: or(queued.code, "queue_not_accepted") } }
    const cap = await ensureLimits({
      ctx, tenantID: fixture.tenants.a.id, agentID: fixture.agents.a1.agentID,
      predicate: limits => numberField(asRecord(at(limits.containers, "tenant")), "limit") === 1,
      apply: async () => {
        await applyQuotaPolicies(db, {
          account: { maxContainers: 4 },
          tenants: [{ tenantID: fixture.tenants.a.id, maxContainers: 1 }, { tenantID: fixture.tenants.b.id, maxContainers: 2 }],
        })
      },
    })
    if (!cap.ok) return projectionFailure(cap.status)
    const seams = resolveSeams(ctx)
    const statusPath = conversationPath(fixture, conv, `turns/${encodeURIComponent(queuedTurnID)}`)
    const poll = await waitForPoll(seams, seams.queueBlockedMaxWaitMs, seams.queueBlockedPollMs, async () => {
      const status = await client.get(statusPath, { token: fixture.keys.tenantA.token })
      const blocked = asRecord(at(asRecord(at(status.json, "turn")), "blocked"))
      return { done: stringField(blocked, "state") === "blocked" && stringField(blocked, "code") === "quota_exceeded",
        value: { status, blocked } }
    })
    if (!poll.done || !poll.value) {
      return {
        pass: false,
        observed: { status: queued.status, queuedStatus: queued.status, queuedTurnID: queuedTurnID.length > 0,
          blockedVisible: false, persisted: false },
        counts: { polls: poll.polls },
      }
    }
    const blocked = poll.value.blocked
    const retryAt = stringField(blocked, "retryAt")
    const status = poll.value.status
    const retryMetadataPresent = all(typeof retryAt === "string", !Number.isNaN(Date.parse(or(retryAt, ""))),
      stringField(blocked, "code") === "quota_exceeded", stringField(blocked, "limit") === "containers",
      stringField(blocked, "scope") === "tenant", stringField(blocked, "state") === "blocked",
      numberField(blocked, "used") === 1, numberField(blocked, "max") === 1)
    const list = await client.get(conversationPath(fixture, conv, "turns"), { token: fixture.keys.tenantA.token })
    const turnsList = at(list.json, "turns")
    const listedTurn = Array.isArray(turnsList)
      ? turnsList.map(item => asRecord(item)).find(item => stringField(item, "id") === queuedTurnID)
      : undefined
    const listedBlockedRecord = asRecord(at(listedTurn, "blocked"))
    const persisted = all(stringField(listedBlockedRecord, "state") === "blocked",
      stringField(listedBlockedRecord, "retryAt") === retryAt, or(numberField(asRecord(list.json), "queueDepth"), 0) >= 1)
    await resetPolicies(ctx)
    const freshConv = uniqueConversation(ctx, fixture.agents.a1, fixture.channels.a1, "queue-after-reset")
    const afterReset = await client.post(conversationPath(fixture, freshConv, "messages"), {
      text: fixture.markers.a1, delivery: "queue", idempotencyKey: checkKey(ctx, "qm-3"),
    }, { token: fixture.keys.tenantA.token })
    const capResetRun = all(afterReset.status === 200, afterReset.ok)
    const accepted = all(queued.status === 202, queued.ok, booleanField(asRecord(queued.json), "queued") === true)
    const pass = all(accepted, cap.ok, retryMetadataPresent, persisted, capResetRun)
    return {
      pass,
      observed: {
        status: status.status, code: or(status.code, ""), blockedCode: or(stringField(blocked, "code"), ""),
        blockedLimit: or(stringField(blocked, "limit"), ""), blockedScope: or(stringField(blocked, "scope"), ""),
        blockedState: or(stringField(blocked, "state"), ""), queuedStatus: queued.status,
        retryAt: or(retryAt, ""), retryMetadataPresent, persisted, blockedVisible: persisted, capResetRun,
      },
      counts: { polls: poll.polls, requests: 4 },
    }
  })
}

async function leaseStopFailedCheck(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  const { fixture, client, db, operatorToken } = ctx
  const seams = ctx.seams
  const setFault = seams === undefined ? undefined : seams.platformFault
  await recorder.record("r1-8.lease.stop_failed_retained", "unconfirmed stop retains lease and records quota.lease.stop_failed (offline seam or explicit residual)", async () => {
    if (!setFault) {
      return {
        pass: true,
        observed: {
          faultSeamAvailable: false, deployedResidual: true, verification: "explicit_residual",
          offlineContract: "fake-extensions stop_failed + test/quota-lease-stop.test.ts",
          residual: DEPLOYED_FAULT_RESIDUAL,
        },
      }
    }
    await resetPolicies(ctx)
    await applyQuotaPolicies(db, {
      account: { maxContainers: 4 },
      tenants: [{ tenantID: fixture.tenants.a.id, maxContainers: 2 }],
    })
    const conv = uniqueConversation(ctx, fixture.agents.a2, fixture.channels.a2, "lease-stop-failed")
    const started = await client.post(conversationPath(fixture, conv, "messages"), {
      text: fixture.markers.a2, delivery: "queue", idempotencyKey: checkKey(ctx, "lsf"),
    }, { token: fixture.keys.tenantA.token })
    const turnID = stringField(asRecord(at(started.json, "turn")), "id")
    if (!turnID) return { pass: false, observed: { status: started.status, code: or(started.code, "turn_start_failed") } }
    await insertStagingLease(db, {
      leaseID: `${ctx.runID}-stop-failed-extra`, tenantID: fixture.tenants.a.id, agentID: fixture.agents.a1.agentID,
    })
    await applyQuotaPolicies(db, {
      account: { maxContainers: 4 },
      tenants: [{ tenantID: fixture.tenants.a.id, maxContainers: 1 }],
    })
    try {
      await setFault("stop_failed")
      const status = await client.get(conversationPath(fixture, conv, `turns/${encodeURIComponent(turnID)}`), {
        token: fixture.keys.tenantA.token,
      })
      const blocked = asRecord(at(asRecord(at(status.json, "turn")), "blocked"))
      const accounting = asRecord(at(asRecord(at(status.json, "turn")), "accounting"))
      const leases = await client.get("/api/leases", { token: operatorToken })
      const active = at(leases.json, "active")
      const leaseRetained = Array.isArray(active) && active.some(item => all(stringField(item, "tenantID") === fixture.tenants.a.id,
        stringField(item, "agentID") === fixture.agents.a2.agentID))
      const metric = await waitForMetric(ctx, "quota.lease.stop_failed", 1)
      const named = all(stringField(blocked, "code") === "quota_exceeded", stringField(blocked, "limit") === "containers",
        stringField(blocked, "scope") === "tenant", stringField(blocked, "state") === "blocked")
      const holdRetained = stringField(accounting, "state") === "held"
      const pass = all(named, leaseRetained, holdRetained, metric.matched)
      return {
        pass,
        observed: {
          status: status.status, code: or(status.code, ""), blockedCode: or(stringField(blocked, "code"), ""),
          blockedLimit: or(stringField(blocked, "limit"), ""), blockedScope: or(stringField(blocked, "scope"), ""),
          blockedState: or(stringField(blocked, "state"), ""), stopConfirmed: false, leaseRetained,
          holdRetained, stopFailedRetained: metric.matched, metricMatched: metric.matched,
        },
      }
    } finally {
      await setFault("none")
      await resetPolicies(ctx)
    }
  })
}

async function failClosedChecks(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  const { fixture, client, db } = ctx
  const seams = ctx.seams
  const setFault = seams === undefined ? undefined : seams.platformFault
  await recorder.record("r1-8.failclosed.lease_cutover", "legacy lease keys fail closed with lease_cutover_pending (offline seam or explicit residual)", async () => {
    if (!setFault) {
      return {
        pass: true,
        observed: {
          faultSeamAvailable: false, deployedResidual: true, verification: "explicit_residual",
          offlineContract: "test/quota-integration.test.ts legacy lease cutover",
          residual: DEPLOYED_FAULT_RESIDUAL,
        },
      }
    }
    await resetPolicies(ctx)
    const conv = uniqueConversation(ctx, fixture.agents.a1, fixture.channels.a1, "cutover")
    try {
      await setFault("lease_cutover")
      const refused = await client.post(conversationPath(fixture, conv, "messages"), {
        text: fixture.markers.a1, delivery: "queue",
      }, { token: fixture.keys.tenantA.token })
      const limits = await client.get("/api/limits", { token: fixture.keys.tenantA.token })
      const leaseCount = await activeLeaseCount(ctx)
      const pass = all(denied(refused, 503, "lease_cutover_pending"), denied(limits, 503, "lease_cutover_pending"), leaseCount === 0)
      return {
        pass,
        observed: {
          status: refused.status, code: or(refused.code, ""), leaseCutoverBlocked: pass, failedClosed: pass,
          leaseCount,
        },
      }
    } finally {
      await setFault("none")
    }
  })
  await recorder.record("r1-8.failclosed.missing_policy_metric", "missing policy 503 quota_unavailable records metric", async () => {
    await resetPolicies(ctx)
    await deleteAccountQuotaPolicy(db)
    try {
      const conv = uniqueConversation(ctx, fixture.agents.a1, fixture.channels.a1, "missing-policy")
      const refused = await client.post(conversationPath(fixture, conv, "messages"), {
        text: fixture.markers.a1, delivery: "queue",
      }, { token: fixture.keys.tenantA.token })
      const metric = await waitForMetric(ctx, "quota.unavailable", 1)
      const leaseCount = await activeLeaseCount(ctx)
      const failClosed = denied(refused, 503, "quota_unavailable")
      const pass = all(failClosed, leaseCount === 0, metric.matched)
      return {
        pass,
        observed: {
          status: refused.status, code: or(refused.code, ""), failedClosed: failClosed,
          metricMatched: metric.matched, leaseCount,
        },
      }
    } finally {
      await applyQuotaPolicies(db, { account: { maxContainers: 4 } })
    }
  })
}

const QUOTA_ALERT_EXPECTED: Record<string, "notice" | "escalation"> = {
  "quota.rejected": "notice",
  "quota.blocked": "notice",
  "quota.stopped": "escalation",
  "quota.storage_rejected": "escalation",
  "quota.unavailable": "escalation",
  "quota.lease.stop_failed": "escalation",
}

type AlertRow = Record<string, unknown> | undefined

function alertEntries(value: unknown): AlertRow[] {
  return Array.isArray(value) ? value.map(item => asRecord(item)) : []
}

function alertSeverityMap(list: AlertRow[]): Map<string, string> {
  const entries = new Map<string, string>()
  for (const alert of list) {
    const name = stringField(alert, "name")
    if (name) entries.set(name, or(stringField(alert, "severity"), ""))
  }
  return entries
}

function quotaAlertSeverityMatched(map: Map<string, string>, required: string[]): boolean {
  const presentQuota = [...map.keys()].filter(name => name.startsWith("quota."))
  return all(
    required.every(name => map.get(name) === QUOTA_ALERT_EXPECTED[name]),
    presentQuota.every(name => QUOTA_ALERT_EXPECTED[name] === undefined || map.get(name) === QUOTA_ALERT_EXPECTED[name]),
  )
}

async function triggerSelfContainedQuotaCounters(ctx: SuiteContext): Promise<{
  failClosed: boolean; refused: boolean
}> {
  const { fixture, client, db } = ctx
  await resetPolicies(ctx)
  await deleteAccountQuotaPolicy(db)
  let unavailable: HttpResult
  try {
    const conv = uniqueConversation(ctx, fixture.agents.a1, fixture.channels.a1, "alert-unavailable")
    unavailable = await client.post(conversationPath(fixture, conv, "messages"), {
      text: fixture.markers.a1, delivery: "queue",
    }, { token: fixture.keys.tenantA.token })
  } finally {
    await applyQuotaPolicies(db, { account: { maxContainers: 4 } })
  }
  await applyQuotaPolicies(db, {
    account: { maxContainers: 4 },
    tenants: [{ tenantID: fixture.tenants.a.id, maxContainers: 1 }, { tenantID: fixture.tenants.b.id, maxContainers: 2 }],
  })
  await insertStagingLease(db, {
    leaseID: `${ctx.runID}-alert-hold`, tenantID: fixture.tenants.a.id, agentID: fixture.agents.a1.agentID,
  })
  const conv = uniqueConversation(ctx, fixture.agents.a1, fixture.channels.a1, "alert-reject")
  const rejected = await client.post(conversationPath(fixture, conv, "messages"), {
    text: fixture.markers.a1, delivery: "queue",
  }, { token: fixture.keys.tenantA.token })
  return { failClosed: denied(unavailable, 503, "quota_unavailable"), refused: denied(rejected, 429, "quota_exceeded") }
}

async function alertsCheck(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  const { operatorToken } = ctx
  await recorder.record("r1-8.alerts.evaluation", "quota alert names/severity evaluated once; delivery gap recorded", async () => {
    const before = await readMetrics(ctx)
    const triggered = await triggerSelfContainedQuotaCounters(ctx)
    const rejectedMetric = await waitForMetric(ctx, "quota.rejected", or(numberField(before, "quota.rejected"), 0) + 1)
    const unavailableMetric = await waitForMetric(ctx, "quota.unavailable", or(numberField(before, "quota.unavailable"), 0) + 1)
    const checked = await ctx.client.post("/api/alerts/check", {}, { token: operatorToken })
    const list = alertEntries(at(checked.json, "alerts"))
    const byName = alertSeverityMap(list)
    const required = ["quota.rejected", "quota.unavailable"]
    const alertNamesMatched = all(required.every(name => byName.has(name)), rejectedMetric.matched)
    const alertSeverityMatched = quotaAlertSeverityMatched(byName, required)
    const listed = await ctx.client.get("/api/alerts", { token: operatorToken })
    const listedList = alertEntries(at(listed.json, "alerts"))
    const listedNames = alertSeverityMap(listedList)
    const listedMatches = all(listed.status === 200, required.every(name => listedNames.has(name)))
    const second = await ctx.client.post("/api/alerts/check", {}, { token: operatorToken })
    const secondAlerts = at(second.json, "alerts")
    const deduped = all(Array.isArray(secondAlerts), Array.isArray(secondAlerts) && secondAlerts.length === 0)
    await resetPolicies(ctx)
    const pass = all(checked.status === 200, triggered.failClosed, triggered.refused,
      alertNamesMatched, alertSeverityMatched, deduped, listedMatches, unavailableMetric.matched)
    return {
      pass,
      observed: {
        status: checked.status, code: or(checked.code, ""), alertsEvaluated: list.length,
        alertNamesMatched, alertSeverityMatched, metricMatched: rejectedMetric.matched && unavailableMetric.matched,
        alertDeliveryGap: true,
        expected: "quota aliases evaluated for notice/escalation severity; write-refusal and fault-only aliases covered offline",
        residual: "quota.storage_rejected and quota.lease.stop_failed alerts cannot be triggered on staging without a write-refusal or fault seam; " +
          "their notice/escalation rules are covered by test/alerts.test.ts and test/scheduled-alerts.test.ts",
      },
      counts: { alerts: list.length, requests: 6 },
    }
  })
}

export async function runR18Extended(ctx: SuiteContext): Promise<SuiteOutput> {
  const recorder = new CheckRecorder("r1-8-extended")
  await storageChecks(ctx, recorder)
  await minutesCheck(ctx, recorder)
  await usdChecks(ctx, recorder)
  await leaseStopFailedCheck(ctx, recorder)
  await failClosedChecks(ctx, recorder)
  await alertsCheck(ctx, recorder)
  await queueCheck(ctx, recorder)
  return recorder.output(
    [
      "R1-8 extended suite covers storage byte/object admission refusal, container-minute ceiling, USD admission ceiling and unknown blocker, queued retry metadata, unconfirmed lease-stop retention, legacy lease cutover and alert evaluation.",
      "USD is an admission ceiling over reported usage plus holds, not a provider hard spend cap; reported spend may lag and an estimate is not a spend ceiling.",
      "Unknown usage cost is a blocker and is never treated as zero or free headroom.",
      "Storage ownership counts only objects recorded in quota_storage_objects; pre-existing R2 objects are not retroactively attributed. Disposable staging seeds quota_storage_objects/container_minute_intervals/quota_usage_daily rows and verifies the product projection before admission.",
      "External alert delivery is evaluation-only here and remains an explicit gap.",
    ],
    [
      "Deployed receipts still require user-approved staging; offline fakes do not create a deployed receipt.",
      "Deployed staging checks source-checkpoint write refusal validation through real admission preflight after seeding quota_storage_objects; the warm quiescent source-checkpoint route requires a bound repository and is covered by product tests plus offline seams.",
      "lease_stop_failed_retained and failclosed.lease_cutover record explicit deployed residuals because disposable staging has no approved fault-injection seam; no production test backdoor was added.",
      "quota.storage_rejected and quota.lease.stop_failed alert aliases are evaluated by offline/product tests; staging observes the self-triggered quota.rejected and quota.unavailable alerts.",
      "Alert channel delivery and real renewal-job timing for confirmed stop remain staging follow-ups.",
    ],
  )
}
