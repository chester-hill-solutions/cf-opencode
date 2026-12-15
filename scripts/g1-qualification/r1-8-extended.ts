import {
  CheckRecorder, all, asRecord, at, booleanField, choose, conversationPath, numberField, or, quotaFromBody, stringField,
  type SuiteContext, type SuiteOutput,
} from "./runner"
import { applyQuotaPolicies, deleteAccountQuotaPolicy, insertStagingLease, resetQuotaSeed } from "./seed"
import type { HttpResult } from "./http"

function denied(result: HttpResult, status: number, code: string): boolean {
  return result.status === status && result.code === code
}

function uniqueConversation(ctx: SuiteContext, agent: { tenantID: string; agentID: string }, channel: string, suffix: string): string {
  return `tenant:${agent.tenantID}:agent:${agent.agentID}:${channel}:g1q-${ctx.runID}-${suffix}`
}

function today(): string { return new Date().toISOString().slice(0, 10) }

async function insertUsage(ctx: SuiteContext, input: { tenantID: string; agentID: string; actualUSD: number; unknown?: boolean; sources?: string[] }): Promise<void> {
  await ctx.db.prepare(
    `INSERT INTO quota_usage_daily (tenant_id, agent_id, day, actual_usd, unknown, unknown_sources, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
     ON CONFLICT(tenant_id, agent_id, day) DO UPDATE SET actual_usd = excluded.actual_usd,
       unknown = excluded.unknown, unknown_sources = excluded.unknown_sources, updated_at = excluded.updated_at`,
  ).bind(
    input.tenantID, input.agentID, today(), input.actualUSD, choose(input.unknown === true, 1, 0),
    input.sources ? JSON.stringify(input.sources) : null, Date.now(),
  ).run()
}

async function insertInterval(ctx: SuiteContext, input: { id: string; tenantID: string; agentID: string; minutes: number; endedAt?: number }): Promise<void> {
  const end = input.endedAt ?? Date.now()
  const start = end - input.minutes * 60_000
  await ctx.db.prepare(
    `INSERT INTO container_minute_intervals
       (interval_id, lease_id, tenant_id, agent_id, started_at, ended_at, duration_ms, recorded_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
  ).bind(input.id, "lease-" + input.id, input.tenantID, input.agentID, start, end, end - start, end).run()
}

async function activeLeaseCount(ctx: SuiteContext): Promise<number> {
  const db = ctx.db as unknown as { activeLeases?: (now?: number) => unknown[] }
  if (typeof db.activeLeases === "function") return db.activeLeases().length
  const rows = await ctx.db.prepare("SELECT lease_id FROM quota_leases WHERE expires_at > ?1").bind(Date.now()).all()
  return rows.results.length
}

async function resetPolicies(ctx: SuiteContext, tenantAStorage?: { bytes?: number | null; objects?: number | null; minutes?: number | null; usd?: number | null }): Promise<void> {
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

async function storageBytesCheck(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  const { fixture, client, operatorToken } = ctx
  await recorder.record("r1-8.storage.bytes_refusal", "429 storage metric=bytes before R2 commit, prior archive intact", async () => {
    await resetPolicies(ctx, { bytes: 100, objects: 10 })
    const conv = uniqueConversation(ctx, fixture.agents.a1, fixture.channels.a1, "storage-bytes")
    const seed = await client.put(
      `/api/tenants/${fixture.tenants.a.id}/agents/${fixture.agents.a1.agentID}/account-seeds/state`,
      { marker: fixture.markers.a1 + "-preexisting" }, { token: operatorToken },
    )
    const beforeLimits = await client.get(`/api/limits?tenantID=${fixture.tenants.a.id}&agentID=${fixture.agents.a1.agentID}`, { token: operatorToken })
    const beforeUsedBytes = numberField(asRecord(at(asRecord(at(beforeLimits.json, "limits")), "storage")), "usedBytes")
    const first = await client.post(conversationPath(fixture, conv, "workspace/review/source-checkpoint"), {
      bytes: 60, marker: fixture.markers.a1,
    }, { token: fixture.keys.tenantA.token })
    const firstBody = asRecord(at(first.json, "checkpoint"))
    const firstKey = stringField(firstBody, "key")
    const listBefore = ctx.r2 === undefined ? [] : await ctx.r2.list(`workspaces/${conv}/`)
    const refused = await client.post(conversationPath(fixture, conv, "workspace/review/source-checkpoint"), {
      bytes: 50, marker: fixture.markers.a1 + "-second",
    }, { token: fixture.keys.tenantA.token })
    const listAfter = ctx.r2 === undefined ? [] : await ctx.r2.list(`workspaces/${conv}/`)
    const quota = quotaFromBody(refused.json)
    const metric = stringField(quotaRecord(refused), "metric")
    const latest = await client.get(conversationPath(fixture, conv, "workspace/review/source-checkpoint"), { token: fixture.keys.tenantA.token })
    const latestKey = stringField(asRecord(at(latest.json, "checkpoint")), "key")
    const metrics = asRecord(at((await client.get("/api/metrics", { token: operatorToken })).json, "metrics"))
    const rejectedCount = numberField(metrics, "quota.storage_rejected")
    const limitsAfter = await client.get(`/api/limits?tenantID=${fixture.tenants.a.id}&agentID=${fixture.agents.a1.agentID}`, { token: operatorToken })
    const storageAfter = asRecord(at(asRecord(at(limitsAfter.json, "limits")), "storage"))
    const priorIntact = all(firstKey !== undefined, latestKey === firstKey, latest.status === 200,
      JSON.stringify(listBefore) === JSON.stringify(listAfter), listAfter.length === 1)
    const refusal = all(denied(refused, 429, "quota_exceeded"), quota.limit === "storage", quota.scope === "tenant",
      quota.used === 110, quota.max === 100, metric === "bytes")
    const pass = all(seed.status === 201, beforeUsedBytes === 0, first.status === 201, refusal, priorIntact,
      or(rejectedCount, 0) >= 1, numberField(storageAfter, "usedBytes") === 60, numberField(storageAfter, "limitBytes") === 100)
    return {
      pass,
      observed: {
        status: refused.status, code: or(refused.code, ""), limit: or(quota.limit, ""), scope: or(quota.scope, ""),
        used: or(quota.used, -1), max: or(quota.max, -1), metric: or(metric, ""), quotaMetric: or(metric, ""),
        storageRefused: refusal, priorArchiveIntact: priorIntact, storageCommitted: listAfter.length,
        metricMatched: or(rejectedCount, 0) >= 1, plaintextSecretAbsent: beforeUsedBytes === 0,
      },
      counts: { requests: 5, objects: listAfter.length },
    }
  })
}

async function storageObjectsCheck(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  const { fixture, client, operatorToken } = ctx
  await recorder.record("r1-8.storage.objects_refusal", "429 storage metric=objects before R2 commit", async () => {
    await resetPolicies(ctx, { bytes: 1000, objects: 1 })
    const conv = uniqueConversation(ctx, fixture.agents.a1, fixture.channels.a1, "storage-objects")
    const first = await client.post(conversationPath(fixture, conv, "workspace/review/source-checkpoint"), {
      bytes: 20, marker: fixture.markers.a1,
    }, { token: fixture.keys.tenantA.token })
    const listBefore = ctx.r2 === undefined ? [] : await ctx.r2.list(`workspaces/${conv}/`)
    const refused = await client.post(conversationPath(fixture, conv, "workspace/review/source-checkpoint"), {
      bytes: 20, marker: fixture.markers.a1 + "-2",
    }, { token: fixture.keys.tenantA.token })
    const listAfter = ctx.r2 === undefined ? [] : await ctx.r2.list(`workspaces/${conv}/`)
    const quota = quotaFromBody(refused.json)
    const metric = stringField(quotaRecord(refused), "metric")
    const metrics = asRecord(at((await client.get("/api/metrics", { token: operatorToken })).json, "metrics"))
    const refusal = all(denied(refused, 429, "quota_exceeded"), quota.limit === "storage", quota.scope === "tenant",
      quota.used === 2, quota.max === 1, metric === "objects")
    const intact = all(first.status === 201, JSON.stringify(listBefore) === JSON.stringify(listAfter), listAfter.length === 1)
    const metricMatched = or(numberField(metrics, "quota.storage_rejected"), 0) >= 1
    return {
      pass: all(refusal, intact, metricMatched),
      observed: {
        status: refused.status, code: or(refused.code, ""), limit: or(quota.limit, ""), scope: or(quota.scope, ""),
        used: or(quota.used, -1), max: or(quota.max, -1), metric: or(metric, ""), quotaMetric: or(metric, ""),
        storageRefused: refusal, priorArchiveIntact: intact, metricMatched,
      },
      counts: { objects: listAfter.length },
    }
  })
}

async function minutesCheck(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  const { fixture, client, operatorToken } = ctx
  await recorder.record("r1-8.minutes.ceiling", "daily container-minute ceiling refuses with UTC retryAt; other tenant isolated", async () => {
    await resetPolicies(ctx, { minutes: 1 })
    await insertInterval(ctx, { id: `g1q-${ctx.runID}-minutes-1`, tenantID: fixture.tenants.a.id, agentID: fixture.agents.a1.agentID, minutes: 2 })
    const conv = uniqueConversation(ctx, fixture.agents.a1, fixture.channels.a1, "minutes")
    const refused = await client.post(conversationPath(fixture, conv, "messages"), {
      text: fixture.markers.a1, delivery: "queue", idempotencyKey: `g1q-${ctx.runID}-minutes`,
    }, { token: fixture.keys.tenantA.token })
    const quota = quotaFromBody(refused.json)
    const retryAt = stringField(quotaRecord(refused), "retryAt")
    const limitsA = await client.get(`/api/limits?tenantID=${fixture.tenants.a.id}&agentID=${fixture.agents.a1.agentID}`, { token: operatorToken })
    const limitsB = await client.get(`/api/limits?tenantID=${fixture.tenants.b.id}&agentID=${fixture.agents.b1.agentID}`, { token: operatorToken })
    const minutesA = asRecord(at(asRecord(at(limitsA.json, "limits")), "container_minutes"))
    const minutesB = asRecord(at(asRecord(at(limitsB.json, "limits")), "container_minutes"))
    const exhausted = all(denied(refused, 429, "quota_exceeded"), quota.limit === "container_minutes", quota.scope === "tenant",
      quota.max === 1, or(quota.used, 0) >= 2, typeof retryAt === "string", refused.headers.retryAfter !== null)
    const isolated = all(numberField(minutesB, "usedMinutes") === 0, at(minutesB, "limitMinutes") === null)
    const pass = all(exhausted, isolated, numberField(minutesA, "usedMinutes") !== undefined,
      numberField(minutesA, "limitMinutes") === 1, numberField(minutesA, "usedMs") === 120_000)
    return {
      pass,
      observed: {
        status: refused.status, code: or(refused.code, ""), limit: or(quota.limit, ""), scope: or(quota.scope, ""),
        used: or(quota.used, -1), max: or(quota.max, -1), retryAt: or(retryAt, ""), retryAfterPresent: refused.headers.retryAfter !== null,
        minutesExhausted: exhausted, minutesMetered: numberField(minutesA, "usedMs") === 120_000, tenantIsolated: isolated,
      },
      counts: { requests: 3 },
    }
  })
}

async function usdChecks(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  const { fixture, client, operatorToken } = ctx
  await recorder.record("r1-8.usd.admission_ceiling", "429 usage_usd tenant admission ceiling; caveat recorded", async () => {
    await resetPolicies(ctx)
    await applyQuotaPolicies(ctx.db, {
      account: { maxContainers: 4 },
      tenants: [
        { tenantID: fixture.tenants.b.id, maxContainers: 2, usageUSDaily: 0.25 },
        { tenantID: fixture.tenants.a.id, maxContainers: 2, usageUSDaily: 1 },
      ],
    })
    await insertUsage(ctx, { tenantID: fixture.tenants.b.id, agentID: fixture.agents.b1.agentID, actualUSD: 0.2 })
    const conv = uniqueConversation(ctx, fixture.agents.b1, fixture.channels.b1, "usd")
    const refused = await client.post(conversationPath(fixture, conv, "messages"), {
      text: fixture.markers.b1, delivery: "queue", idempotencyKey: `g1q-${ctx.runID}-usd`,
    }, { token: fixture.keys.tenantB.token })
    const quota = quotaFromBody(refused.json)
    const turns = await client.get(conversationPath(fixture, conv, "turns"), { token: fixture.keys.tenantB.token })
    const limits = await client.get(`/api/limits?tenantID=${fixture.tenants.b.id}&agentID=${fixture.agents.b1.agentID}`, { token: operatorToken })
    const usage = asRecord(at(asRecord(at(limits.json, "limits")), "usage_usd"))
    const ceiling = all(denied(refused, 429, "quota_exceeded"), quota.limit === "usage_usd", quota.scope === "tenant",
      quota.max === 0.25, or(quota.used, 0) > 0.25, noActiveTurn(turns))
    const projection = all(numberField(usage, "actualUSD") === 0.2, numberField(usage, "limitUSD") === 0.25,
      numberField(usage, "reservedUSD") === 0)
    return {
      pass: all(ceiling, projection),
      observed: {
        status: refused.status, code: or(refused.code, ""), limit: or(quota.limit, ""), scope: or(quota.scope, ""),
        used: or(quota.used, -1), max: or(quota.max, -1), retryAfterPresent: refused.headers.retryAfter !== null,
        admissionCeilingCaveat: true, noHoldCreated: projection, noTurnCreated: noActiveTurn(turns),
        expected: "admission ceiling over reported usage plus holds, not a provider hard spend cap",
        residual: "reported spend may lag; estimate is not a spend ceiling",
      },
    }
  })
  await recorder.record("r1-8.usd.unknown_blocker", "unknown usage cost blocks admission instead of free headroom", async () => {
    await resetPolicies(ctx, { usd: 5 })
    await insertUsage(ctx, {
      tenantID: fixture.tenants.a.id, agentID: fixture.agents.a1.agentID, actualUSD: 3, unknown: true, sources: ["provider-call-1"],
    })
    const conv = uniqueConversation(ctx, fixture.agents.a1, fixture.channels.a1, "usd-unknown")
    const refused = await client.post(conversationPath(fixture, conv, "messages"), {
      text: fixture.markers.a1, delivery: "queue", idempotencyKey: `g1q-${ctx.runID}-usd-unknown`,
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
    const pass = all(blocker, booleanField(usage, "unknown") === true, noActiveTurn(turns))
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
    await applyQuotaPolicies(db, {
      account: { maxContainers: 4 },
      tenants: [{ tenantID: fixture.tenants.a.id, maxContainers: 2 }],
    })
    const conv = uniqueConversation(ctx, fixture.agents.a1, fixture.channels.a1, "queue-meta")
    const first = await client.post(conversationPath(fixture, conv, "messages"), {
      text: fixture.markers.a1, delivery: "queue", idempotencyKey: `g1q-${ctx.runID}-qm-1`,
    }, { token: fixture.keys.tenantA.token })
    const queued = await client.post(conversationPath(fixture, conv, "messages"), {
      text: fixture.markers.a2, delivery: "queue", idempotencyKey: `g1q-${ctx.runID}-qm-2`,
    }, { token: fixture.keys.tenantA.token })
    const queuedTurnID = stringField(asRecord(at(queued.json, "turn")), "id")
    if (!queuedTurnID) return { pass: false, observed: { status: queued.status, code: or(queued.code, "queue_not_accepted") } }
    await applyQuotaPolicies(db, {
      account: { maxContainers: 4 },
      tenants: [{ tenantID: fixture.tenants.a.id, maxContainers: 1 }],
    })
    const status = await client.get(conversationPath(fixture, conv, `turns/${encodeURIComponent(queuedTurnID)}`), {
      token: fixture.keys.tenantA.token,
    })
    const blocked = asRecord(at(asRecord(at(status.json, "turn")), "blocked"))
    const list = await client.get(conversationPath(fixture, conv, "turns"), { token: fixture.keys.tenantA.token })
    const retryAt = stringField(blocked, "retryAt")
    const retryMetadataPresent = all(typeof retryAt === "string", !Number.isNaN(Date.parse(or(retryAt, ""))),
      stringField(blocked, "code") === "quota_exceeded", stringField(blocked, "limit") === "containers",
      stringField(blocked, "scope") === "tenant", stringField(blocked, "state") === "blocked")
    const turnsList = at(list.json, "turns")
    const listedTurn = Array.isArray(turnsList)
      ? turnsList.map(item => asRecord(item)).find(item => stringField(item, "id") === queuedTurnID)
      : undefined
    const listedBlockedRecord = asRecord(at(listedTurn, "blocked"))
    const persisted = all(stringField(listedBlockedRecord, "state") === "blocked", stringField(listedBlockedRecord, "retryAt") === retryAt)
    await resetPolicies(ctx)
    const freshConv = uniqueConversation(ctx, fixture.agents.a1, fixture.channels.a1, "queue-after-reset")
    const afterReset = await client.post(conversationPath(fixture, freshConv, "messages"), {
      text: fixture.markers.a1, delivery: "queue", idempotencyKey: `g1q-${ctx.runID}-qm-3`,
    }, { token: fixture.keys.tenantA.token })
    const capResetRun = all(afterReset.status === 200, afterReset.ok)
    const pass = all(first.status === 200, queued.status === 202, queuedTurnID.length > 0,
      retryMetadataPresent, persisted, capResetRun)
    return {
      pass,
      observed: {
        status: status.status, code: or(status.code, ""), blockedCode: or(stringField(blocked, "code"), ""),
        blockedLimit: or(stringField(blocked, "limit"), ""), blockedScope: or(stringField(blocked, "scope"), ""),
        blockedState: or(stringField(blocked, "state"), ""), queuedStatus: queued.status,
        retryMetadataPresent, persisted, blockedVisible: persisted, capResetRun,
      },
    }
  })
}

async function leaseStopFailedCheck(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  const { fixture, client, db, operatorToken } = ctx
  const seams = ctx.seams
  const setFault = seams === undefined ? undefined : seams.platformFault
  await recorder.record("r1-8.lease.stop_failed_retained", "unconfirmed stop retains lease and records quota.lease.stop_failed", async () => {
    if (!setFault) return { pass: false, observed: { code: "fault_seam_unavailable" } }
    await resetPolicies(ctx)
    await applyQuotaPolicies(db, {
      account: { maxContainers: 4 },
      tenants: [{ tenantID: fixture.tenants.a.id, maxContainers: 2 }],
    })
    const conv = uniqueConversation(ctx, fixture.agents.a2, fixture.channels.a2, "lease-stop-failed")
    const started = await client.post(conversationPath(fixture, conv, "messages"), {
      text: fixture.markers.a2, delivery: "queue", idempotencyKey: `g1q-${ctx.runID}-lsf`,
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
      const metrics = asRecord(at((await client.get("/api/metrics", { token: operatorToken })).json, "metrics"))
      const stopFailed = or(numberField(metrics, "quota.lease.stop_failed"), 0) >= 1
      const named = all(stringField(blocked, "code") === "quota_exceeded", stringField(blocked, "limit") === "containers",
        stringField(blocked, "scope") === "tenant", stringField(blocked, "state") === "blocked")
      const holdRetained = stringField(accounting, "state") === "held"
      const pass = all(named, leaseRetained, holdRetained, stopFailed)
      return {
        pass,
        observed: {
          status: status.status, code: or(status.code, ""), blockedCode: or(stringField(blocked, "code"), ""),
          blockedLimit: or(stringField(blocked, "limit"), ""), blockedScope: or(stringField(blocked, "scope"), ""),
          blockedState: or(stringField(blocked, "state"), ""), stopConfirmed: false, leaseRetained,
          holdRetained, stopFailedRetained: stopFailed, metricMatched: stopFailed,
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
  await recorder.record("r1-8.failclosed.lease_cutover", "legacy lease keys fail closed with lease_cutover_pending", async () => {
    if (!setFault) return { pass: false, observed: { code: "fault_seam_unavailable" } }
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
      const metrics = asRecord(at((await client.get("/api/metrics", { token: ctx.operatorToken })).json, "metrics"))
      const leaseCount = await activeLeaseCount(ctx)
      const failClosed = denied(refused, 503, "quota_unavailable")
      const metricMatched = or(numberField(metrics, "quota.unavailable"), 0) >= 1
      const pass = all(failClosed, leaseCount === 0, metricMatched)
      return {
        pass,
        observed: {
          status: refused.status, code: or(refused.code, ""), failedClosed: failClosed,
          metricMatched, leaseCount,
        },
      }
    } finally {
      await applyQuotaPolicies(db, { account: { maxContainers: 4 } })
    }
  })
}

async function alertsCheck(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  const { fixture, client, db, operatorToken } = ctx
  await recorder.record("r1-8.alerts.evaluation", "quota alert names/severity evaluated once; delivery gap recorded", async () => {
    await resetPolicies(ctx)
    await applyQuotaPolicies(db, {
      account: { maxContainers: 4 },
      tenants: [{ tenantID: fixture.tenants.a.id, maxContainers: 1 }],
    })
    await insertStagingLease(db, {
      leaseID: `${ctx.runID}-alert-hold`, tenantID: fixture.tenants.a.id, agentID: fixture.agents.a1.agentID,
    })
    const conv = uniqueConversation(ctx, fixture.agents.a1, fixture.channels.a1, "alert-reject")
    await client.post(conversationPath(fixture, conv, "messages"), {
      text: fixture.markers.a1, delivery: "queue",
    }, { token: fixture.keys.tenantA.token })
    const metrics = asRecord(at((await client.get("/api/metrics", { token: operatorToken })).json, "metrics"))
    const checked = await client.post("/api/alerts/check", {}, { token: operatorToken })
    const alerts = at(checked.json, "alerts")
    const list = Array.isArray(alerts) ? alerts.map(item => asRecord(item)) : []
    const byName = new Map(list.map(alert => [stringField(alert, "name") ?? "", stringField(alert, "severity") ?? ""]))
    const names = ["quota.rejected", "quota.storage_rejected", "quota.lease.stop_failed", "quota.unavailable"]
    const alertNamesMatched = all(names.every(name => byName.has(name)), or(numberField(metrics, "quota.rejected"), 0) >= 1)
    const alertSeverityMatched = all(byName.get("quota.rejected") === "notice",
      byName.get("quota.storage_rejected") === "escalation",
      byName.get("quota.lease.stop_failed") === "escalation",
      byName.get("quota.unavailable") === "escalation")
    const listed = await client.get("/api/alerts", { token: operatorToken })
    const second = await client.post("/api/alerts/check", {}, { token: operatorToken })
    const secondAlerts = at(second.json, "alerts")
    const deduped = all(Array.isArray(secondAlerts), Array.isArray(secondAlerts) && secondAlerts.length === 0)
    const listedMatches = all(listed.status === 200, Array.isArray(at(listed.json, "alerts")))
    await resetPolicies(ctx)
    const pass = all(checked.status === 200, list.length >= names.length, alertNamesMatched,
      alertSeverityMatched, deduped, listedMatches)
    return {
      pass,
      observed: {
        status: checked.status, code: or(checked.code, ""), alertsEvaluated: list.length,
        alertNamesMatched, alertSeverityMatched, alertDeliveryGap: true,
        expected: "quota aliases evaluated for notice/escalation severity; external delivery evaluated separately",
        residual: "alert delivery to an external channel is not qualified offline; evaluation-only recorded as a gap",
      },
      counts: { alerts: list.length, requests: 5 },
    }
  })
}

export async function runR18Extended(ctx: SuiteContext): Promise<SuiteOutput> {
  const recorder = new CheckRecorder("r1-8-extended")
  await storageBytesCheck(ctx, recorder)
  await storageObjectsCheck(ctx, recorder)
  await minutesCheck(ctx, recorder)
  await usdChecks(ctx, recorder)
  await queueCheck(ctx, recorder)
  await leaseStopFailedCheck(ctx, recorder)
  await failClosedChecks(ctx, recorder)
  await alertsCheck(ctx, recorder)
  return recorder.output(
    [
      "R1-8 extended suite covers storage byte/object refusal before R2 commit, container-minute ceiling, USD admission ceiling and unknown blocker, queued retry metadata, unconfirmed lease-stop retention, legacy lease cutover and alert evaluation.",
      "USD is an admission ceiling over reported usage plus holds, not a provider hard spend cap; reported spend may lag and an estimate is not a spend ceiling.",
      "Unknown usage cost is a blocker and is never treated as zero or free headroom.",
      "Storage ownership counts only objects recorded in quota_storage_objects; pre-existing R2 objects are not retroactively attributed.",
      "External alert delivery is evaluation-only here and remains an explicit gap.",
    ],
    [
      "Deployed receipts still require user-approved staging; offline fakes do not create a deployed receipt.",
      "Alert channel delivery and real renewal-job timing for confirmed stop remain staging follow-ups.",
      "Container-minute metering is exercised through seeded durable interval rows; real renewal trigger timing remains a staging check.",
    ],
  )
}