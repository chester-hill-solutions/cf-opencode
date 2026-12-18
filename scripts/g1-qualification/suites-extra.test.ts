import { describe, expect, setSystemTime, test } from "bun:test"
import { FakeDeployment } from "./fake-deployment"
import { FakeQualificationBackend } from "./fake-extensions"
import { FakeEgressFixture } from "./fake-egress"
import { HttpClient } from "./http"
import { runR13Mutations } from "./r1-3-mutations"
import { runR18Extended } from "./r1-8-extended"
import { runR19Extended } from "./r1-9-extended"
import { runR17 } from "./r1-7"
import { runG1C } from "./g1-c"
import { serializeReceipt, validateReceipt } from "./receipt"
import { buildReceipt, CLEANUP_PENDING, CONFIGURED_SUITES, runAllSuites } from "./run"
import { seedCoreFixture, type CoreFixture } from "./seed"
import type { R2Probe } from "./seams"
import type { SuiteContext, SuiteOutput } from "./runner"

const RUN_ID = "g1q-testrun-extra"
const candidate = {
  commit: "a".repeat(40),
  workerVersion: null,
  images: {
    base: "registry.example.test/base@sha256:" + "b".repeat(64),
    evented: "registry.example.test/evented@sha256:" + "c".repeat(64),
  },
  profile: "custom-1cpu-2gib",
}

interface Harness {
  deployment: FakeDeployment
  backend: FakeQualificationBackend
  egress: FakeEgressFixture
  client: HttpClient
  fixture: CoreFixture
  ctx: SuiteContext
  stop: () => void
}

async function setup(): Promise<Harness> {
  const deployment = new FakeDeployment()
  const backend = new FakeQualificationBackend(deployment)
  deployment.use(backend)
  const baseUrl = deployment.start()
  const client = new HttpClient({ baseUrl, sseIdleTimeoutMs: 500, sseMaxDurationMs: 5_000 })
  const fixture = await seedCoreFixture({
    client, operatorToken: deployment.operatorToken, db: deployment.db, runID: RUN_ID,
  })
  const egress = new FakeEgressFixture(candidate).start()
  const r2: R2Probe = {
    list: async prefix => [...backend.r2.keys()].filter(key => key.startsWith(prefix)).sort(),
    getText: async key => backend.r2.get(key) ?? null,
  }
  const ctx: SuiteContext = {
    client, operatorToken: deployment.operatorToken, fixture, db: deployment.db, runID: RUN_ID,
    candidate, egress, r2,
    lifecycle: {
      idleClose: async key => backend.idleClose(key),
      renewLease: async key => backend.renewLease(key),
    },
    seams: {
      leaseRenewalMaxWaitMs: 500,
      leaseRenewalPollMs: 1,
      turnWaitMaxMs: 500,
      turnWaitPollMs: 1,
      queueBlockedMaxWaitMs: 500,
      queueBlockedPollMs: 1,
      sseRevokeMaxWaitMs: 2_000,
      platformFault: async mode => backend.setFaultMode(mode),
      sleep: async () => new Promise(resolve => setTimeout(resolve, 1)),
    },
  }
  return {
    deployment, backend, egress, client, fixture, ctx,
    stop: () => { egress.stop(); deployment.stop() },
  }
}

function expectAllPass(output: SuiteOutput): void {
  for (const check of output.checks) {
    expect(check.pass, `${check.checkID}: ${JSON.stringify(check.observed)}`).toBe(true)
  }
}

function expectReceipt(output: SuiteOutput, harness: Harness): void {
  const scan = {
    secrets: [
      harness.deployment.operatorToken, ...harness.fixture.secretScan.secrets,
      harness.egress.upstreamSecret, harness.egress.scopedToken, harness.egress.wrongToken,
      harness.egress.gitUpstreamToken, harness.egress.gitScopedGrant, harness.egress.browserToken,
      harness.egress.browserAccessSecret, harness.egress.opencodePassword,
    ],
    markers: harness.fixture.secretScan.markers,
  }
  const receipt = buildReceipt({
    suite: output.suite, runID: RUN_ID, snapshot: { candidate, environment: {
      label: RUN_ID, host: "g1q-testrun-extra.workers.dev", tenancyMode: "strict",
      migrations: ["0001_tenancy.sql", "0006_quota_integration.sql"],
    } },
    output, cleanup: { ...CLEANUP_PENDING, attempted: true, confirmed: true, workerAbsent: true, containerAppsAbsent: true, d1Absent: true, r2Absent: true },
    generatedAt: "2026-12-15T12:00:00.000Z",
  })
  const validation = validateReceipt(receipt)
  expect(validation.errors).toEqual([])
  const serialized = serializeReceipt(receipt, scan)
  expect(serialized).not.toContain("R1_7A_UPSTREAM_")
  for (const secret of scan.secrets) expect(serialized).not.toContain(secret)
  for (const marker of scan.markers) expect(serialized).not.toContain(marker)
}

describe("remaining G1 offline qualification suites", () => {
  test("R1-9 extended product-surface checks pass and redact; residuals stay explicit", async () => {
    const harness = await setup()
    try {
      harness.backend.r2.set(`workspaces/${harness.fixture.conversations.b1}/fixture.tar.gz`, "enc:seeded")
      const output = await runR19Extended(harness.ctx)
      expectAllPass(output)
      expect(output.checks.length).toBe(8)
      expect(output.checks.map(check => check.checkID)).toEqual([
        "r1-9.storage.preferences_scoped", "r1-9.storage.vault_operator_allowlist",
        "r1-9.storage.provider_surface_boundary", "r1-9.checkpoints.prefix_ownership",
        "r1-9.workspace.repository_scoped", "r1-9.operator.browser_session_boundary",
        "r1-9.mcp.principal_isolation", "r1-9.d1.fault_variants",
      ])
      const fault = output.checks.find(check => check.checkID === "r1-9.d1.fault_variants")
      expect(fault?.observed.mode).toBe("offline-injected-fault-seam")
      expect(output.residuals.join(" ")).toContain("Provider connection ciphertext-at-rest")
      expect(output.residuals.join(" ")).toContain("account-seed write/read/injection")
      expectReceipt(output, harness)
      expect(CONFIGURED_SUITES["r1-9-extended"].status).toBe("implemented")
    } finally { harness.stop() }
  })

  test("R1-9 extended omits fault check and records residual without an injected fault seam", async () => {
    const harness = await setup()
    try {
      const ctx = { ...harness.ctx, seams: undefined }
      const output = await runR19Extended(ctx)
      expectAllPass(output)
      expect(output.checks.find(check => check.checkID === "r1-9.d1.fault_variants")).toBeUndefined()
      expect(output.residuals.join(" ")).toContain("separate disposable deployment variant")
    } finally { harness.stop() }
  })

  test("R1-9 extended fails checkpoint probe when R2 probe is unavailable", async () => {
    const harness = await setup()
    try {
      const ctx = { ...harness.ctx, r2: undefined }
      const output = await runR19Extended(ctx)
      expect(output.checks.find(c => c.checkID === "r1-9.checkpoints.prefix_ownership")?.pass).toBe(false)
      expect(output.checks.find(c => c.checkID === "r1-9.workspace.repository_scoped")?.pass).toBe(true)
      expect(output.checks.find(c => c.checkID === "r1-9.seeds.prefix_isolated")).toBeUndefined()
    } finally { harness.stop() }
  })

  test.each(["00:00", "00:01", "12:00"])("R1-8 extended checks pass with USD caveat at %s UTC", async time => {
    const harness = await setup()
    try {
      setSystemTime(new Date(`2026-12-18T${time}:00Z`))
      const output = await runR18Extended(harness.ctx)
      expectAllPass(output)
      const usd = output.checks.find(c => c.checkID === "r1-8.usd.admission_ceiling")
      expect(usd?.observed.admissionCeilingCaveat).toBe(true)
      const unknown = output.checks.find(c => c.checkID === "r1-8.usd.unknown_blocker")
      expect(unknown?.observed.unknownUsageBlocker).toBe(true)
      const alerts = output.checks.find(c => c.checkID === "r1-8.alerts.evaluation")
      expect(alerts?.observed.alertDeliveryGap).toBe(true)
      expect(output.limitations.join(" ")).toContain("not a provider hard spend cap")
      expectReceipt(output, harness)
    } finally {
      setSystemTime()
      harness.stop()
    }
  })

  test("R1-8 extended records explicit residual when deployed fault seams are unavailable", async () => {
    const harness = await setup()
    try {
      const output = await runR18Extended({ ...harness.ctx, seams: undefined })
      expectAllPass(output)
      const stop = output.checks.find(c => c.checkID === "r1-8.lease.stop_failed_retained")
      expect(stop?.observed.faultSeamAvailable).toBe(false)
      expect(stop?.observed.deployedResidual).toBe(true)
      expect(stop?.observed.residual).toContain("no production backdoor")
      const cutover = output.checks.find(c => c.checkID === "r1-8.failclosed.lease_cutover")
      expect(cutover?.observed.faultSeamAvailable).toBe(false)
      expect(cutover?.observed.deployedResidual).toBe(true)
      expect(output.residuals.join(" ")).toContain("explicit deployed residuals")
      expectReceipt(output, harness)
    } finally { harness.stop() }
  })

  test("R1-3 mutation lifecycle suite exercises recycle/restore/idle-close/lease-renewal", async () => {
    const harness = await setup()
    try {
      const output = await runR13Mutations(harness.ctx)
      expectAllPass(output)
      expect(output.checks.map(c => c.checkID)).toContain("r1-3.mutation.recycle_restart")
      expect(output.checks.map(c => c.checkID)).toContain("r1-3.mutation.idle_close")
      expectReceipt(output, harness)
    } finally { harness.stop() }
  })

  test("R1-3 mutations fail idle/renewal checks without injectable lifecycle seam", async () => {
    const harness = await setup()
    try {
      const ctx = { ...harness.ctx, lifecycle: undefined }
      const output = await runR13Mutations(ctx)
      expect(output.checks.find(c => c.checkID === "r1-3.mutation.idle_close")?.pass).toBe(false)
      expect(output.checks.find(c => c.checkID === "r1-3.mutation.lease_renewal")?.pass).toBe(false)
      expect(output.checks.find(c => c.checkID === "r1-3.mutation.recycle_restart")?.pass).toBe(true)
    } finally { harness.stop() }
  })

  test("R1-7 broader egress suite records explicit residuals and self-approval non-pass", async () => {
    const harness = await setup()
    try {
      const output = await runR17(harness.ctx)
      for (const check of output.checks) {
        if (check.checkID === "r1-7.self_approval.residual") {
          expect(check.pass).toBe(false)
          expect(check.observed.selfApprovalResidualObserved).toBe(true)
          expect(check.observed.approvalBoundaryClaimed).toBe(false)
        } else {
          expect(check.pass, `${check.checkID}: ${JSON.stringify(check.observed)}`).toBe(true)
        }
        expect(check.observed.expected).toBeString()
        expect(check.observed.residual).toBeString()
      }
      expect(output.residuals.join(" ")).toContain("not an R1-7 isolated pass")
      expect(output.residuals.join(" ")).toContain("Self-approval residual")
      expectReceipt(output, harness)
      expect(CONFIGURED_SUITES["r1-7"].reason).toContain("provider-egress-qualification")
    } finally { harness.stop() }
  })

  test("G1-C CLI/neutral/MCP parity suite passes against fake backend", async () => {
    const harness = await setup()
    const queuedCancelRequests: string[] = []
    harness.deployment.override = (request, url) => {
      const parts = url.pathname.split("/").filter(Boolean)
      if (parts[0] !== "api" || parts[1] !== "conversations" || !parts[2]) return undefined
      let key: string
      try { key = decodeURIComponent(parts[2]) } catch { return undefined }
      if (key.endsWith("-queued-cancel")) queuedCancelRequests.push(request.method + " " + parts.slice(3).join("/"))
      return undefined
    }
    try {
      const output = await runG1C(harness.ctx)
      expectAllPass(output)
      expect(output.checks.map(c => c.checkID)).toContain("g1-c.cancel.reconnect_parity")
      const cancel = output.checks.find(c => c.checkID === "g1-c.cancel.reconnect_parity")
      expect(cancel?.observed).toMatchObject({
        activeObservedRunning: true, activeSubmitStatus: 200,
        queuedStatus: 202, queuedCancelStatus: 202,
        queuedCleared: true, queuedCancelObservedStop: false, queuedCancelSettled: true,
        activeTurnPresent: true, activeTurnState: "running",
        queuedTurnState: "cancelled", queuedTurnCleared: true,
        noQueuedTurnsRemaining: true, queueDepth: 0,
        queuedSubmitAttempts: 1, queuedSubmitRateLimited: false,
        queuedSubmitRetryAfter: null, queuedSubmitWaitMs: 0, queuedSubmitCode: "",
      })
      const firstSubmit = queuedCancelRequests.indexOf("POST messages")
      const activeStatus = queuedCancelRequests.findIndex((entry, index) => index > firstSubmit && entry.startsWith("GET turns/"))
      const secondSubmit = queuedCancelRequests.indexOf("POST messages", firstSubmit + 1)
      expect(firstSubmit).toBeGreaterThanOrEqual(0)
      expect(activeStatus).toBeGreaterThan(firstSubmit)
      expect(secondSubmit).toBeGreaterThan(activeStatus)
      expect(CONFIGURED_SUITES.browser.status).toBe("follow-up")
      expect(CONFIGURED_SUITES.slack.status).toBe("follow-up")
      expectReceipt(output, harness)
    } finally { harness.stop() }
  })

  test("G1-C queued cancel accepts a turn list that omits the cancelled queued turn", async () => {
    const harness = await setup()
    harness.deployment.override = (_request, url) => {
      const parts = url.pathname.split("/").filter(Boolean)
      if (parts[0] !== "api" || parts[1] !== "conversations" || parts[3] !== "turns" || parts.length !== 4) return undefined
      let key: string
      try { key = decodeURIComponent(parts[2] ?? "") } catch { return undefined }
      if (!key.endsWith("-queued-cancel")) return undefined
      const conversation = harness.deployment.conversations.get(key)
      if (!conversation) return undefined
      const list = harness.deployment.turnList(conversation)
      return Response.json({
        ...list,
        turns: list.turns.filter(turn => (turn as { state?: string }).state !== "cancelled"),
      })
    }
    try {
      const output = await runG1C(harness.ctx)
      expectAllPass(output)
      const cancel = output.checks.find(c => c.checkID === "g1-c.cancel.reconnect_parity")
      expect(cancel?.observed.queuedTurnState).toBe("absent")
      expect(cancel?.observed.queuedTurnCleared).toBe(true)
      expect(cancel?.observed.noQueuedTurnsRemaining).toBe(true)
      expectReceipt(output, harness)
    } finally { harness.stop() }
  })

  test("G1-C retries a rate_limited queued submit respecting Retry-After with diagnostics", async () => {
    const harness = await setup()
    let queuedMessageCalls = 0
    harness.deployment.override = (request, url) => {
      const parts = url.pathname.split("/").filter(Boolean)
      if (parts[0] !== "api" || parts[1] !== "conversations" || parts[3] !== "messages") return undefined
      let key: string
      try { key = decodeURIComponent(parts[2] ?? "") } catch { return undefined }
      if (!key.endsWith("-queued-cancel")) return undefined
      queuedMessageCalls += 1
      if (queuedMessageCalls === 2) {
        return Response.json(
          { error: { code: "RATE_LIMITED", message: "Too many requests, please try again later." } },
          { status: 429, headers: { "retry-after": "1", "ratelimit-limit": "60", "ratelimit-remaining": "0" } },
        )
      }
      return undefined
    }
    try {
      const output = await runG1C(harness.ctx)
      expectAllPass(output)
      const cancel = output.checks.find(c => c.checkID === "g1-c.cancel.reconnect_parity")
      expect(cancel?.observed).toMatchObject({
        queuedStatus: 202, queuedCancelStatus: 202, queuedClearedOnly: true,
        queuedSubmitAttempts: 2, queuedSubmitRateLimited: true,
        queuedSubmitRetryAfter: "1", queuedSubmitWaitMs: 1_000, queuedSubmitCode: "",
      })
      expect(queuedMessageCalls).toBe(3)
      expectReceipt(output, harness)
    } finally { harness.stop() }
  })

  test("G1-C does not retry or mask quota_exceeded 429 diagnostics", async () => {
    const harness = await setup()
    let queuedMessageCalls = 0
    harness.deployment.override = (request, url) => {
      const parts = url.pathname.split("/").filter(Boolean)
      if (parts[0] !== "api" || parts[1] !== "conversations" || parts[3] !== "messages") return undefined
      let key: string
      try { key = decodeURIComponent(parts[2] ?? "") } catch { return undefined }
      if (!key.endsWith("-queued-cancel")) return undefined
      queuedMessageCalls += 1
      if (queuedMessageCalls === 2) {
        return Response.json(
          { ok: false, error: "quota exceeded: containers", code: "quota_exceeded",
            quota: { limit: "containers", scope: "tenant", used: 4, max: 4 } },
          { status: 429 },
        )
      }
      return undefined
    }
    try {
      const output = await runG1C(harness.ctx)
      const cancel = output.checks.find(c => c.checkID === "g1-c.cancel.reconnect_parity")
      expect(cancel?.pass).toBe(false)
      expect(cancel?.observed).toMatchObject({
        queuedStatus: 429, queuedCancelStatus: 404, queuedClearedOnly: false,
        queuedSubmitAttempts: 1, queuedSubmitRateLimited: false,
        queuedSubmitRetryAfter: null, queuedSubmitWaitMs: 0, queuedSubmitCode: "quota_exceeded",
      })
      expect(queuedMessageCalls).toBe(2)
    } finally { harness.stop() }
  })

  test("runAllSuites registers and runs every implemented suite", async () => {
    const harness = await setup()
    try {
      const outputs = await runAllSuites(harness.ctx)
      expect(outputs.map(output => output.suite)).toEqual([
        "r1-9-core", "r1-8-quota", "r1-3-lifecycle", "r1-9-extended", "r1-8-extended",
        "r1-3-lifecycle-mutations", "r1-7-egress", "g1-c-parity",
      ])
      for (const output of outputs) {
        if (output.suite === "r1-7-egress") {
          const self = output.checks.find(c => c.checkID === "r1-7.self_approval.residual")
          expect(self?.pass).toBe(false)
          continue
        }
        expectAllPass(output)
      }
    } finally { harness.stop() }
  })
})
