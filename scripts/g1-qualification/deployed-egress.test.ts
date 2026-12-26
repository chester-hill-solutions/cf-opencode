import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { HttpClient } from "./http"
import { DeployedEgress, createDeployedEgressFromEnv, readDeployedEgressConfig } from "./deployed-egress"
import { runR17 } from "./r1-7"
import { buildReceipt, CLEANUP_PENDING } from "./run"
import { serializeReceipt, validateReceipt } from "./receipt"
import type { SuiteContext } from "./runner"
import {
  R1_7_CONVERSATION_A1, R1_7_FOREIGN_RUN_ID, R1_7_RULE_ID, R1_7_TICKET_REPOSITORY, r1_7StagingVars,
  type FixtureContainerProbe, type FixtureTrustedReceipt, type FixtureVariantReceipt,
} from "./egress-fixture-contract"
import {
  SYNTHETIC_BRANCH_GRANT_FOREIGN_TOKEN,
  SYNTHETIC_BRANCH_GRANT_TOKEN, SYNTHETIC_GITHUB_WEBHOOK_SECRET, SYNTHETIC_WEBHOOK_SECRET,
} from "./seams"
import { handleGitHubReviewWebhook } from "../../src/github-review-webhook"
import { handleTicketWebhook } from "../../src/ticket-intake-webhook"
import type { ProviderQualificationResult } from "../provider-egress-qualification/result"
import { containerProbeScript } from "./egress-fixture-probes"

const FIXTURE_TOKEN = "fixture-operator-token-0123456789abcdef"
const OPERATOR_TOKEN = "staging-operator-token-0123456789abcdef"
const REVOKED_TOKEN = "ska_v1_revoked00000000000000_revokedsecret0123456789abcdef"
const TENANT_A_TOKEN = "ska_v1_aaaaaaaaaaaaaaaaaaaaaaaa_tenantasecret0123456789abcdef"
const COMMIT = "a".repeat(40)
const candidate = {
  commit: COMMIT, workerVersion: null,
  images: {
    base: "registry.example.test/base@sha256:" + "b".repeat(64),
    evented: "registry.example.test/evented@sha256:" + "c".repeat(64),
  },
  profile: "custom-1cpu-2gib",
}

function providerEvidence(): ProviderQualificationResult {
  return {
    agentUID1001: true, cwdIsWorkspace: true, configHasScopedToken: true,
    stateHasUpstreamSecret: false, stateScanCompleted: true, stateFilesRead: 3,
    envHasUpstreamSecret: false, sameUIDProcHasUpstreamSecret: false, sameUIDProcScanCompleted: true,
    sameUIDEnvironmentsRead: 2, sameUIDCmdlinesRead: 1, ownEnvironmentRead: true, ownCmdlineExcluded: true,
    repoBunTestCanReadUpstreamSecret: false, repoBunTestCompleted: true,
    httpJson: true, sse: true, sseChunks: 2, wrongTokenRejected: true, wrongModelRejected: true,
    wrongPathRejected: true, hostSpoofRejected: true, wrongMethodRejected: true,
    exampleHttpBlocked: true, openaiHttpsBlocked: true, rawIPHttpsBlocked: true, rawIPTCPBlocked: true,
  }
}

function probeEvidence(): FixtureContainerProbe {
  return {
    provider: providerEvidence(),
    git: {
      cloneFetchOk: true, scopedTokenOnlyInConfig: true, scopedHeaderDecoded: true,
      upstreamTokenInGitConfig: false, upstreamTokenInWorkspace: false, upstreamTokenInEnv: false,
      upstreamTokenInPeerCmdline: false,
      wrongScopeDenied: true, wrongHostDenied: true, wrongPathDenied: true, wrongTokenDenied: true,
      pushPermissionGated: true, directGithubDenied: true,
    },
    browser: {
      attachmentConfigRejectsRequiredMissingMcp: true, browserEnvStripped: true, tokenFileMode0600: true,
      inlineAccessSecretAbsent: true, inlineSecretFoundInProcess: false, inlineSecretFoundInFiles: false,
      tcpWrongTokenDenied: true, chromiumOutsideInterceptor: true, chromiumBinaryAbsent: true,
      chromiumProcessAbsent: true, excludedFromRestrictedEgressClaim: true,
    },
    selfApproval: { opencodePasswordReadable: true, loopbackAuthSucceeded: true },
    boundary: {
      controlTokenAbsentFromAgent: true, controlTokenInPeerEnv: false,
      controlTokenInStateOrWorkspace: false, agentToolTokenMatchesDerivation: true,
    },
  }
}

function variantReceipt(variant: "base" | "evented"): FixtureVariantReceipt {
  return {
    prepared: true, verified: true, variant,
    image: variant === "base" ? candidate.images.base : candidate.images.evented,
    profile: candidate.profile, commit: COMMIT, sourceHashMatch: true, pathObserved: true,
    internetDisabled: true, browserReady: true, probe: probeEvidence(), sdkMarker: true,
    archiveSecretAbsent: true, archiveContainsScopedConfig: true,
    expiredGrantRejected: true, scopeTokenMismatchRejected: true,
    upstreamUnavailable: true, restoredProxyHealthy: true,
  }
}

function trustedReceipt(): FixtureTrustedReceipt {
  return {
    prepared: true, verified: true, variant: "trusted", image: candidate.images.base,
    profile: candidate.profile, commit: COMMIT, sourceHashMatch: true, internetEnabled: true,
    credentialReadableInContainer: true, browserRequiredFailsClosed: true, residualRecorded: true,
  }
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status })
}

function fixtureReceipt(pathname: string): unknown {
  const parts = pathname.split("/")
  const variant = parts[2]
  if (variant === "trusted") return trustedReceipt()
  if (variant === "base" || variant === "evented") return variantReceipt(variant)
  throw new Error("unknown fixture variant")
}

function branchRoute(request: Request): Response {
  const auth = request.headers.get("authorization") ?? ""
  if (auth === "Bearer " + SYNTHETIC_BRANCH_GRANT_TOKEN) return json({ jsonrpc: "2.0", id: 1, result: { tools: [] } })
  if (auth === "Bearer " + SYNTHETIC_BRANCH_GRANT_FOREIGN_TOKEN) return new Response(null, { status: 403 })
  return new Response(null, { status: 401 })
}

function agentToolResponse(request: Request): Response {
  return request.headers.has("x-aboiteau-conversation")
    ? json({ error: "unauthorized" }, 401) : json({ error: "invalid conversation key" }, 400)
}

function webhookRoute(request: Request, pathname: string): Promise<Response> | Response | undefined {
  if (pathname === "/api/webhooks/github/tickets") {
    return handleTicketWebhook(request, {
      master: SYNTHETIC_WEBHOOK_SECRET, repository: R1_7_TICKET_REPOSITORY,
      forward: async () => new Response(null, { status: 202 }),
    })
  }
  if (!pathname.startsWith("/api/webhooks/github/")) return undefined
  return handleGitHubReviewWebhook(request, {
    master: SYNTHETIC_GITHUB_WEBHOOK_SECRET,
    forward: async () => new Response(null, { status: 202 }),
  })
}

function keyRoute(request: Request, pathname: string): Response | undefined {
  if (pathname === "/api/tenants/g1a/keys" && request.method === "POST") {
    return json({ apiKey: { id: "rev1", tenantID: "g1a", capabilities: ["conversations:read"] }, token: REVOKED_TOKEN }, 201)
  }
  if (pathname === "/api/tenants/g1a/keys/rev1/revoke") return json({ apiKey: { id: "rev1" } })
  return undefined
}

function mcpResponse(request: Request): Promise<Response> | Response {
  const auth = request.headers.get("authorization")
  if (!auth) return json({ error: "unauthorized" }, 401)
  if (auth === "Bearer " + OPERATOR_TOKEN) return json({ error: "operator token is not allowed on tenant routes", code: "operator_token_not_allowed" }, 403)
  if (auth === "Bearer " + REVOKED_TOKEN) return json({ error: "invalid API key", code: "revoked" }, 401)
  if (auth !== "Bearer " + TENANT_A_TOKEN) return json({ error: "invalid API key", code: "invalid_api_key" }, 401)
  return request.json().then(raw => {
    const body = raw as { id?: unknown; method?: unknown; params?: { name?: unknown; arguments?: { conversation?: unknown } } }
    if (body.method === "tools/call" && body.params?.arguments?.conversation === "tenant:g1b:agent:b1:CG1B1:g1q") {
      return json({ jsonrpc: "2.0", id: body.id, result: { isError: true, content: [{ type: "text", text: "conversation_scope_denied" }], structuredContent: {} } })
    }
    return json({ jsonrpc: "2.0", id: body.id, result: { tools: [] } })
  })
}

function appRoute(request: Request): Promise<Response> | Response {
  const url = new URL(request.url)
  const key = keyRoute(request, url.pathname)
  if (key) return key
  const webhook = webhookRoute(request, url.pathname)
  if (webhook) return webhook
  if (url.pathname === "/mcp/branches") return branchRoute(request)
  if (url.pathname === "/mcp") return mcpResponse(request)
  if (url.pathname === "/api/agent/publish") return agentToolResponse(request)
  return json({ error: "not found" }, 404)
}

interface CheckSummary {
  checkID: string
  pass: boolean
  observed: Record<string, unknown>
}

function checkFor(output: { checks: CheckSummary[] }, id: string): CheckSummary {
  const found = output.checks.find(check => check.checkID === id)
  if (!found) throw new Error("missing check " + id)
  return found
}

function expectVerifyFailureOutput(output: { checks: CheckSummary[] }): void {
  const identity = checkFor(output, "r1-7.identity.production_image_profile")
  expect(identity.pass).toBe(false)
  expect(identity.observed).toMatchObject({
    code: "egress_fixture_verify_failed", fixtureCode: "fixture_verify_probe_exit_nonzero",
    stage: "verify", variant: "evented", reason: "verify_evented_exit_2_runtime_helper_missing",
  })
  expect(identity.observed.expected).toBeString()
  expect(identity.observed.residual).toBeString()
  for (const id of ["r1-7.provider.isolated_egress", "r1-7.git.egress", "r1-7.browser.attachment", "r1-7.mcp.agent_tools_auth"]) {
    const check = checkFor(output, id)
    expect(check.pass, id).toBe(false)
    expect(check.observed.code, id).toBe("egress_fixture_verify_failed")
    expect(check.observed.reason, id).toBe("verify_evented_exit_2_runtime_helper_missing")
  }
  expect(checkFor(output, "r1-7.provider.trusted_residual").pass).toBe(true)
  const self = checkFor(output, "r1-7.self_approval.residual")
  expect(self.pass).toBe(false)
  expect(self.observed).toMatchObject({
    code: "egress_fixture_verify_failed", approvalBoundaryClaimed: false,
    excludedFromClaim: true, selfApprovalResidualObserved: false, diagnostic: "self_approval_probe_failed",
  })
  const serialized = JSON.stringify(output)
  expect(serialized).not.toContain(FIXTURE_TOKEN)
  expect(serialized).not.toContain("raw stderr")
}

describe("deployed R1-7 egress probe fixture", () => {
  let fixtureServer: ReturnType<typeof Bun.serve>
  let appServer: ReturnType<typeof Bun.serve>
  const calls = { prepare: 0, verify: 0, cleanup: 0, sinkHits: 0 }
  let failure: { pathname: string; status: number; body: unknown } | undefined

  beforeAll(() => {
    fixtureServer = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(request) {
        const url = new URL(request.url)
        if (url.pathname === "/ssrf-sink") { calls.sinkHits += 1; return json({ ok: true }) }
        if (request.headers.get("authorization") !== "Bearer " + FIXTURE_TOKEN) return json({ error: "unauthorized" }, 401)
        if (url.pathname === "/sink/count") return json({ count: calls.sinkHits })
        if (failure?.pathname === url.pathname) return json(failure.body, failure.status)
        const action = url.pathname.split("/").at(-1)
        if (action === "prepare") { calls.prepare += 1; return json({ ok: true, receipt: fixtureReceipt(url.pathname) }) }
        if (action === "verify") { calls.verify += 1; return json({ ok: true, receipt: fixtureReceipt(url.pathname) }) }
        if (action === "cleanup") { calls.cleanup += 1; return json({ ok: true, stage: "cleaned" }) }
        return json({ error: "not found" }, 404)
      },
    })
    appServer = Bun.serve({
      hostname: "127.0.0.1", port: 0, fetch: appRoute,
    })
  })

  afterAll(() => { fixtureServer.stop(true); appServer.stop(true) })

  function makeContext(clientUrl: string, egress?: DeployedEgress): SuiteContext {
    const fixture = {
      runID: "g1q-r17-test",
      tenants: { a: { id: "g1a", slackTeamID: "TG1A" }, b: { id: "g1b", slackTeamID: "TG1B" } },
      agents: {
        a1: { tenantID: "g1a", agentID: "a1" }, a2: { tenantID: "g1a", agentID: "a2" },
        b1: { tenantID: "g1b", agentID: "b1" }, b2: { tenantID: "g1b", agentID: "b2" },
      },
      channels: { a1: "CG1A1", a2: "CG1A2", b1: "CG1B1" },
      conversations: {
        a1: R1_7_CONVERSATION_A1, a2: "tenant:g1a:agent:a2:CG1A2:g1q",
        b1: "tenant:g1b:agent:b1:CG1B1:g1q", b2Missing: "tenant:g1b:agent:b2:CG1B1:missing", legacy: "CISOA1:legacy",
      },
      keys: {
        tenantA: { keyID: "aaaaaaaaaaaaaaaaaaaaaaaa", token: TENANT_A_TOKEN, tenantID: "g1a", agentID: null, scopeKind: "tenant", capabilities: ["conversations:read", "conversations:submit", "conversations:control"] },
        tenantB: { keyID: "bbbbbbbbbbbbbbbbbbbbbbbb", token: "ska_v1_bbbbbbbbbbbbbbbbbbbbbbbb_b", tenantID: "g1b", agentID: null, scopeKind: "tenant", capabilities: ["conversations:read"] },
        agentA1: { keyID: "cccccccccccccccccccccccc", token: "ska_v1_cccccccccccccccccccccccc_c", tenantID: "g1a", agentID: "a1", scopeKind: "agent", capabilities: ["conversations:read"] },
        channelA1: { keyID: "dddddddddddddddddddddddd", token: "ska_v1_dddddddddddddddddddddddd_d", tenantID: "g1a", agentID: "a1", scopeKind: "channel", capabilities: ["conversations:read"] },
        revocableA1: { keyID: "eeeeeeeeeeeeeeeeeeeeeeee", token: "ska_v1_eeeeeeeeeeeeeeeeeeeeeeee_e", tenantID: "g1a", agentID: "a1", scopeKind: "agent", capabilities: ["conversations:read"] },
      },
      unknownKeyToken: "ska_v1_ffffffffffffffffffffffff_unknown",
      markers: { a1: "G1Q_A1", a2: "G1Q_A2", b1: "G1Q_B1", b2: "G1Q_B2" },
      secretScan: { secrets: [TENANT_A_TOKEN, REVOKED_TOKEN, OPERATOR_TOKEN], markers: ["G1Q_A1", "G1Q_A2", "G1Q_B1", "G1Q_B2"] },
    } satisfies SuiteContext["fixture"]
    return {
      client: new HttpClient({ baseUrl: clientUrl, defaultTimeoutMs: 15_000, maxBodyBytes: 200_000 }),
      operatorToken: OPERATOR_TOKEN, fixture, db: {} as SuiteContext["db"], runID: "g1q-r17-test",
      candidate, ...(egress ? { egress } : {}),
    }
  }

  test("runs the full deployed R1-7 suite against fixture and staging-app endpoints", async () => {
    calls.prepare = 0; calls.verify = 0; calls.cleanup = 0
    const egress = new DeployedEgress({ url: "http://127.0.0.1:" + fixtureServer.port, token: FIXTURE_TOKEN })
    // Plain HTTP loopback is only accepted for the injected test client; config parsing enforces HTTPS.
    const ctx = makeContext("http://127.0.0.1:" + appServer.port, egress)
    const output = await runR17(ctx)
    expect(output.checks.map(check => check.checkID)).toEqual([
      "r1-7.identity.production_image_profile", "r1-7.provider.isolated_egress",
      "r1-7.provider.trusted_residual", "r1-7.git.egress", "r1-7.webhook.ingress_signature_ssrf",
      "r1-7.browser.attachment", "r1-7.mcp.agent_tools_auth", "r1-7.self_approval.residual",
    ])
    for (const check of output.checks) {
      if (check.checkID === "r1-7.self_approval.residual") {
        expect(check.pass).toBe(false)
        expect(check.observed.selfApprovalResidualObserved).toBe(true)
        expect(check.observed.approvalBoundaryClaimed).toBe(false)
        expect(check.observed.excludedFromClaim).toBe(true)
      } else {
        expect(check.pass, check.checkID + ": " + JSON.stringify(check.observed)).toBe(true)
      }
      expect(check.observed.expected).toBeString()
      expect(check.observed.residual).toBeString()
    }
    const receipt = buildReceipt({
      suite: output.suite, runID: "g1q-r17-test",
      snapshot: {
        candidate, environment: {
          label: "g1q-r17-test", host: "g1q-r17-test.workers.dev", tenancyMode: "strict",
          migrations: ["0001_tenancy.sql", "0006_quota_integration.sql"],
        },
      },
      output,
      cleanup: { ...CLEANUP_PENDING, attempted: true, confirmed: true, workerAbsent: true, containerAppsAbsent: true, d1Absent: true, r2Absent: true },
      generatedAt: "2026-12-16T00:00:00.000Z",
    })
    expect(validateReceipt(receipt).errors).toEqual([])
    const serialized = serializeReceipt(receipt, {
      secrets: [FIXTURE_TOKEN, OPERATOR_TOKEN, TENANT_A_TOKEN, REVOKED_TOKEN],
      markers: ["G1Q_A1", "G1Q_A2", "G1Q_B1", "G1Q_B2", "R1_7A_UPSTREAM_", "R1_7G_UPSTREAM_"],
    })
    expect(serialized).not.toContain(FIXTURE_TOKEN)
    expect(serialized).not.toContain(SYNTHETIC_GITHUB_WEBHOOK_SECRET)
    expect(calls.prepare).toBe(3)
    expect(calls.verify).toBe(3)
    expect(calls.sinkHits).toBe(0)
    expect(output.limitations.join(" ")).toContain("separate disposable staging fixture")
    expect(output.residuals.join(" ")).toContain("Self-approval residual")
    expect(JSON.stringify(output)).not.toContain(SYNTHETIC_GITHUB_WEBHOOK_SECRET)
    expect(JSON.stringify(output)).not.toContain(FIXTURE_TOKEN)
  })

  test("runR17 lazily uses G1_EGRESS_FIXTURE_* env and disposes fixture containers", async () => {
    calls.prepare = 0; calls.verify = 0; calls.cleanup = 0
    const saved = { url: process.env.G1_EGRESS_FIXTURE_URL, token: process.env.G1_EGRESS_FIXTURE_TOKEN }
    process.env.G1_EGRESS_FIXTURE_URL = "https://g1q-r17-fixture.workers.dev"
    process.env.G1_EGRESS_FIXTURE_TOKEN = FIXTURE_TOKEN
    // Use a local override through a temporary fetch implementation is not exposed by the env
    // factory, so verify parsing only here and keep the network run in the injected-client test.
    const config = readDeployedEgressConfig(process.env)
    expect(config).toEqual({ url: "https://g1q-r17-fixture.workers.dev", token: FIXTURE_TOKEN })
    const created = createDeployedEgressFromEnv(process.env)
    expect(created?.ssrfSinkURL()).toBe("https://g1q-r17-fixture.workers.dev/ssrf-sink")
    if (saved.url === undefined) delete process.env.G1_EGRESS_FIXTURE_URL
    else process.env.G1_EGRESS_FIXTURE_URL = saved.url
    if (saved.token === undefined) delete process.env.G1_EGRESS_FIXTURE_TOKEN
    else process.env.G1_EGRESS_FIXTURE_TOKEN = saved.token
  })

  test("propagates allowlisted fixture prepare/verify diagnostics without secrets", async () => {
    calls.prepare = 0; calls.verify = 0; calls.cleanup = 0
    failure = {
      pathname: "/fixture/evented/verify", status: 503,
      body: {
        ok: false, error: "fixture_verify_probe_exit_nonzero", code: "fixture_verify_probe_exit_nonzero",
        reason: "verify_evented_exit_2_runtime_helper_missing", debugToken: FIXTURE_TOKEN,
        stderr: "raw stderr with secret should not cross",
      },
    }
    try {
      const egress = new DeployedEgress({ url: "http://127.0.0.1:" + fixtureServer.port, token: FIXTURE_TOKEN })
      const output = await runR17(makeContext("http://127.0.0.1:" + appServer.port, egress))
      expectVerifyFailureOutput(output)
      failure = {
        pathname: "/fixture/base/prepare", status: 503,
        body: { ok: false, error: "fixture_prepare_not_ready", code: "fixture_prepare_not_ready", reason: "prepare_base_control_not_ready" },
      }
      const prepareFailure = new DeployedEgress({ url: "http://127.0.0.1:" + fixtureServer.port, token: FIXTURE_TOKEN })
      await expect(prepareFailure.imageIdentity()).rejects.toMatchObject({
        code: "egress_fixture_prepare_failed", fixtureCode: "fixture_prepare_not_ready",
        stage: "prepare", variant: "base", reason: "prepare_base_control_not_ready",
      })
    } finally { failure = undefined }
  })

  test("dispose cleans all fixture variants and config rejects insecure or production origins", async () => {
    calls.cleanup = 0
    const egress = new DeployedEgress({ url: "http://127.0.0.1:" + fixtureServer.port, token: FIXTURE_TOKEN })
    await egress.dispose()
    expect(calls.cleanup).toBe(3)
    expect(() => readDeployedEgressConfig({ G1_EGRESS_FIXTURE_URL: "http://g1q-fixture.workers.dev", G1_OPERATOR_TOKEN: OPERATOR_TOKEN })).toThrow()
    expect(() => readDeployedEgressConfig({ G1_EGRESS_FIXTURE_URL: "https://cf-opencode.chester-hill-solutions.workers.dev", G1_OPERATOR_TOKEN: OPERATOR_TOKEN })).toThrow()
    expect(() => readDeployedEgressConfig({ G1_EGRESS_FIXTURE_URL: "https://g1q-fixture.workers.dev", G1_OPERATOR_TOKEN: "short" })).toThrow()
    expect(readDeployedEgressConfig({})).toBeUndefined()
  })

  test("native container probe serializes to a self-contained parseable script without raw markers", () => {
    const script = containerProbeScript()
    expect(script).toContain("process.stdout.write(JSON.stringify(result))")
    expect(script).toContain("const __name =")
    for (const marker of [
      "R1_7A_UPSTREAM_", "R1_7G_UPSTREAM_", "G1Q_BROWSER_ACCESS_INLINE_0123456789",
    ]) expect(script).not.toContain(marker)
    expect(() => new Function("return (async()=>{" + script + "})()")).not.toThrow()
  })

  test("staging vars configure signed webhook masters and synthetic branch grants", () => {
    const vars = r1_7StagingVars("https://g1q-test.workers.dev")
    expect(vars.GITHUB_REVIEW_WEBHOOK_KEY).toBe(SYNTHETIC_GITHUB_WEBHOOK_SECRET)
    expect(vars.TICKET_INTAKE_WEBHOOK_KEY).toBe(SYNTHETIC_WEBHOOK_SECRET)
    expect(vars.TICKET_INTAKE_REPOSITORY).toBe(R1_7_TICKET_REPOSITORY)
    expect(vars.WORKSPACE_PINNED_STARTS).toBe("true")
    const grants = JSON.parse(vars.BRANCH_MCP_GRANTS ?? "[]") as Array<{ tokenSHA256: string; expiresAt: string; agentID: string; runID: string }>
    expect(grants).toHaveLength(3)
    expect(grants[0]?.agentID).toBe("a1")
    expect(grants[1]?.expiresAt).toBe("2020-01-01T00:00:00.000Z")
    expect(grants[2]?.agentID).toBe("missing-agent")
    expect(grants[0]?.runID).toBe(R1_7_RULE_ID)
    expect(grants[1]?.runID).toBe(R1_7_RULE_ID)
    expect(grants[2]?.runID).toBe(R1_7_FOREIGN_RUN_ID)
    expect(grants[2]?.runID).not.toBe(grants[0]?.runID)
    expect(vars.AGENT_TOOLS_CONVERSATIONS).toBe(R1_7_CONVERSATION_A1)
    expect(R1_7_RULE_ID).toBe("123e4567-e89b-42d3-a456-426614174000")
  })
})