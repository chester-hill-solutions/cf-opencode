import { describe, expect, test } from "bun:test"
import { FakeDeployment } from "./fake-deployment"
import { HttpClient } from "./http"
import { runR13 } from "./r1-3"
import { runR18 } from "./r1-8"
import { runR19 } from "./r1-9"
import { validateReceipt, serializeReceipt } from "./receipt"
import { buildReceipt, CLEANUP_PENDING, CONFIGURED_SUITES, runCoreSuites } from "./run"
import { seedCoreFixture, type CoreFixture } from "./seed"
import type { SuiteContext, SuiteOutput } from "./runner"

const RUN_ID = "g1q-testrun-abc123"

interface Harness {
  deployment: FakeDeployment
  client: HttpClient
  fixture: CoreFixture
  ctx: SuiteContext
}

async function setup(): Promise<Harness> {
  const deployment = new FakeDeployment()
  const baseUrl = deployment.start()
  const client = new HttpClient({ baseUrl, sseIdleTimeoutMs: 500, sseMaxDurationMs: 5_000 })
  const fixture = await seedCoreFixture({
    client, operatorToken: deployment.operatorToken, db: deployment.db, runID: RUN_ID,
  })
  const ctx: SuiteContext = {
    client,
    operatorToken: deployment.operatorToken,
    fixture,
    db: deployment.db,
    runID: RUN_ID,
    seams: {
      leaseRenewalMaxWaitMs: 500,
      leaseRenewalPollMs: 1,
      turnWaitMaxMs: 500,
      turnWaitPollMs: 1,
      queueBlockedMaxWaitMs: 500,
      queueBlockedPollMs: 1,
      sseRevokeMaxWaitMs: 2_000,
      sleep: async () => new Promise(resolve => setTimeout(resolve, 1)),
    },
  }
  return { deployment, client, fixture, ctx }
}

function passById(output: SuiteOutput, checkID: string): boolean | undefined {
  return output.checks.find(check => check.checkID === checkID)?.pass
}

function expectAllPass(output: SuiteOutput): void {
  for (const check of output.checks) {
    expect(check.pass, `${check.checkID}: ${JSON.stringify(check.observed)}`).toBe(true)
  }
}

function snapshotFor(fixture: CoreFixture) {
  void fixture
  return {
    candidate: {
      commit: "a".repeat(40),
      workerVersion: null,
      images: {
        base: "registry.example.test/base@sha256:" + "b".repeat(64),
        evented: "registry.example.test/evented@sha256:" + "c".repeat(64),
      },
      profile: "custom-1cpu-2gib",
    },
    environment: {
      label: RUN_ID,
      host: "g1q-testrun-abc123.workers.dev",
      tenancyMode: "strict",
      migrations: ["0001_tenancy.sql", "0006_quota_integration.sql"],
    },
  }
}

describe("core suite runners against fake HTTP/SSE deployment and injected D1", () => {
  test("seeds tenants, agents, bindings and keys and passes core R1-9/R1-8/R1-3 checks", async () => {
    const harness = await setup()
    try {
      expect(harness.deployment.tenants.size).toBe(2)
      expect(harness.deployment.agents.size).toBe(4)
      expect(harness.deployment.channels.size).toBe(3)
      expect(harness.deployment.keysByID.size).toBe(5)
      expect(harness.deployment.db.account?.maxContainers).toBe(4)
      expect(harness.fixture.conversations.a1).toContain("tenant:g1a:agent:a1:")
      expect(harness.fixture.secretScan.secrets.length).toBeGreaterThanOrEqual(6)

      const outputs = await runCoreSuites(harness.ctx)
      expect(outputs.map(output => output.suite)).toEqual(["r1-9-core", "r1-8-quota", "r1-3-lifecycle"])
      for (const output of outputs) expectAllPass(output)
      expect(passById(outputs[0] as SuiteOutput, "r1-9.revocation.sse_closed")).toBe(true)
      expect(passById(outputs[1] as SuiteOutput, "r1-8.lease.renewal_stop")).toBe(true)
      expect(passById(outputs[2] as SuiteOutput, "r1-3.debug.readable")).toBe(true)

      const scan = {
        secrets: [harness.deployment.operatorToken, ...harness.fixture.secretScan.secrets],
        markers: harness.fixture.secretScan.markers,
      }
      for (const output of outputs) {
        const receipt = buildReceipt({
          suite: output.suite,
          runID: RUN_ID,
          snapshot: snapshotFor(harness.fixture),
          output,
          cleanup: { ...CLEANUP_PENDING, attempted: true, confirmed: true, workerAbsent: true, containerAppsAbsent: true, d1Absent: true, r2Absent: true },
          generatedAt: "2026-12-15T12:00:00.000Z",
        })
        expect(validateReceipt(receipt).ok).toBe(true)
        const serialized = serializeReceipt(receipt, scan)
        expect(serialized).not.toContain(harness.deployment.operatorToken)
        for (const token of harness.fixture.secretScan.secrets) expect(serialized).not.toContain(token)
        for (const marker of harness.fixture.secretScan.markers) expect(serialized).not.toContain(marker)
      }
      expect(CONFIGURED_SUITES["r1-7"].status).toBe("implemented")
      expect(CONFIGURED_SUITES["r1-7"].reason).toContain("provider-egress-qualification")
      expect(CONFIGURED_SUITES["g1-c"].status).toBe("implemented")
      expect(CONFIGURED_SUITES.slack.status).toBe("follow-up")
    } finally {
      harness.deployment.stop()
    }
  })

  test("R1-9 fails a check when a cross-tenant read unexpectedly succeeds", async () => {
    const harness = await setup()
    try {
      const crossKey = harness.fixture.conversations.b1
      const tenantAToken = harness.fixture.keys.tenantA.token
      harness.deployment.override = (request, url) => {
        const path = decodeURIComponent(url.pathname)
        if (request.method === "GET" && path.includes(crossKey) &&
          request.headers.get("authorization") === `Bearer ${tenantAToken}`) {
          return Response.json({ ok: true })
        }
        return undefined
      }
      const output = await runR19(harness.ctx)
      expect(passById(output, "r1-9.identity.scope_cross_tenant")).toBe(false)
      expect(passById(output, "r1-9.state.cross_tenant_reads")).toBe(false)
      expect(passById(output, "r1-9.state.positive_control")).toBe(true)
      expect(passById(output, "r1-9.quota.missing_policy_fail_closed")).toBe(true)
    } finally {
      harness.deployment.stop()
    }
  })

  test("R1-8 fails only the affected cap check when admission unexpectedly succeeds", async () => {
    const harness = await setup()
    try {
      const accountTarget = harness.fixture.conversations.b1
      harness.deployment.override = (_request, url) => {
        const path = decodeURIComponent(url.pathname)
        if (url.pathname.endsWith("/messages") && path.includes(accountTarget)) {
          return Response.json({ ok: true, turn: { id: "turn_unexpected" } })
        }
        return undefined
      }
      const output = await runR18(harness.ctx)
      expect(passById(output, "r1-8.caps.account_scope")).toBe(false)
      expect(passById(output, "r1-8.caps.agent_scope")).toBe(true)
      expect(passById(output, "r1-8.limits.projection")).toBe(true)
      expect(passById(output, "r1-8.queue.blocked")).toBe(true)
      expect(passById(output, "r1-8.lease.renewal_stop")).toBe(true)
    } finally {
      harness.deployment.stop()
    }
  })

  test("R1-3 fails inspection checks when debug is unavailable while recovery remains readable", async () => {
    const harness = await setup()
    try {
      const q1 = await harness.client.post(
        `/api/conversations/${encodeURIComponent(harness.fixture.conversations.a1)}/messages`,
        { text: harness.fixture.markers.a1, delivery: "queue", idempotencyKey: "g1q-fixture-turn" },
        { token: harness.fixture.keys.tenantA.token },
      )
      expect(q1.ok).toBe(true)
      harness.deployment.override = (_request, url) => {
        if (url.pathname.includes("/debug")) return Response.json({ error: "unavailable" }, { status: 503 })
        return undefined
      }
      const output = await runR13(harness.ctx)
      expect(passById(output, "r1-3.debug.readable")).toBe(false)
      expect(passById(output, "r1-3.runtime.inspection_isolated")).toBe(false)
      expect(passById(output, "r1-3.conversation.turns_list")).toBe(true)
      expect(passById(output, "r1-3.recovery.passive_read")).toBe(true)
    } finally {
      harness.deployment.stop()
    }
  })
})
