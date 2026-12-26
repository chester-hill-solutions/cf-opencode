import { createHash, createHmac } from "node:crypto"
import {
  CheckRecorder, MCP_ACCEPT_HEADERS, all, any, asRecord, at, booleanField, choose, mcpPayload, responseLeaks,
  type CheckObservation, type SuiteContext,
} from "./runner"
import type { ObservedValue } from "./receipt"
import {
  SYNTHETIC_BRANCH_GRANT_EXPIRED_TOKEN, SYNTHETIC_BRANCH_GRANT_FOREIGN_TOKEN, SYNTHETIC_BRANCH_GRANT_TOKEN,
  SYNTHETIC_CONTROL_TOKEN, SYNTHETIC_GITHUB_WEBHOOK_SECRET, SYNTHETIC_WEBHOOK_SECRET,
} from "./seams"
import { PROVIDER_EGRESS_QUALIFICATION_PROFILE } from "../provider-egress-qualification/fixture-identity"
import { deriveGitHubReviewWebhookSecret } from "../../src/github-review-webhook"
import { deriveTicketWebhookSecret } from "../../src/ticket-intake-webhook"
import { mintKey, revokeKey } from "./seed"
import type { HttpResult } from "./http"
import { DeployedEgressError, isDeployedEgress, type DeployedEgressSeams } from "./deployed-egress"
import { R1_7_RULE_ID, R1_7_TICKET_REPOSITORY } from "./egress-fixture-contract"

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex")
const hmac = (key: string, value: string) => createHmac("sha256", key).update(value).digest("hex")
const AGENT_TOOL_TOKEN = sha256("aboiteau-agent-tools:v1\0" + SYNTHETIC_CONTROL_TOKEN)

type DeployedRecorder = Pick<CheckRecorder, "record">

function failureFields(error: unknown): Record<string, ObservedValue> {
  if (!(error instanceof DeployedEgressError)) {
    return {
      code: "egress_probe_failed", reason: "unexpected_exception", fixtureCode: "fixture_response_missing",
      stage: "unknown", variant: "unknown",
    }
  }
  return {
    code: error.code, reason: error.reason, fixtureCode: error.fixtureCode,
    stage: error.stage, variant: error.variant,
    ...(error.status === null ? {} : { status: error.status }),
  }
}

function failureObserved(checkID: string, expected: string | number | boolean, error: unknown): Record<string, ObservedValue> {
  const base: Record<string, ObservedValue> = {
    expected: typeof expected === "boolean" ? String(expected) : expected,
    residual: "fixture adapter failed before path-specific observation; see allowlisted reason/stage/variant",
    ...failureFields(error),
  }
  if (checkID === "r1-7.self_approval.residual") {
    base.selfApprovalResidualObserved = false
    base.approvalBoundaryClaimed = false
    base.excludedFromClaim = true
    base.diagnostic = "self_approval_probe_failed"
  }
  return base
}

function protectedRecorder(recorder: DeployedRecorder): DeployedRecorder {
  return {
    record: (checkID: string, expected: string | number | boolean, work: () => Promise<CheckObservation>) =>
      recorder.record(checkID, expected, async () => {
        try { return await work() } catch (error) {
          return { pass: false, observed: failureObserved(checkID, expected, error) }
        }
      }),
  }
}

function bodyText(result: { text?: string; json?: unknown }): string {
  if (typeof result.text === "string") return result.text
  if (result.json === undefined) return ""
  return JSON.stringify(result.json)
}

function mcpBody(result: HttpResult): { isError?: boolean; contentText: string } {
  const rpc = asRecord(at(mcpPayload(result), "result"))
  return { isError: booleanField(rpc, "isError"), contentText: JSON.stringify(rpc) ?? "" }
}

function imagePass(probe: Awaited<ReturnType<DeployedEgressSeams["imageIdentity"]>>, candidate: NonNullable<SuiteContext["candidate"]>): boolean {
  const digestMatch = all(probe.baseDigest === candidate.images.base, probe.eventedDigest === candidate.images.evented)
  const profileMatch = all(probe.profile === candidate.profile, probe.profile === PROVIDER_EGRESS_QUALIFICATION_PROFILE)
  return all(digestMatch, profileMatch, probe.commit === candidate.commit)
}

async function identityCheck(ctx: SuiteContext, recorder: DeployedRecorder, egress: DeployedEgressSeams): Promise<void> {
  await recorder.record("r1-7.identity.production_image_profile", "candidate base/evented digests, commit, profile match probed image", async () => {
    const probe = await egress.imageIdentity()
    const native = await egress.nativeEvidence()
    if (!ctx.candidate) return { pass: false, observed: { code: "candidate_unavailable" } }
    const pass = all(imagePass(probe, ctx.candidate), probe.sourceHashMatch, probe.basePathObserved,
      probe.eventedPathObserved, probe.internetPolicy === "isolated", native.base.sourceHashMatch, native.evented.sourceHashMatch)
    return {
      pass,
      observed: {
        expected: "production base and evented image paths both observed on the pinned custom-1cpu-2gib profile with matching source hashes",
        residual: "identity covers the two pinned candidate image variants and custom-1cpu-2gib; other profiles or unpinned images are not covered",
        imageIdentityMatches: imagePass(probe, ctx.candidate),
        basePathObserved: probe.basePathObserved, eventedPathObserved: probe.eventedPathObserved,
        sourceHashMatches: probe.sourceHashMatch, internetPolicy: probe.internetPolicy,
        pathObserved: all(probe.basePathObserved, probe.eventedPathObserved),
      },
    }
  })
}

async function providerChecks(recorder: DeployedRecorder, egress: DeployedEgressSeams): Promise<void> {
  await recorder.record("r1-7.provider.isolated_egress", "brokered provider path: no upstream credential leak, fixed-host JSON+SSE, denials", async () => {
    const probe = await egress.providerIsolated()
    const native = await egress.nativeEvidence()
    const noLeak = all(!probe.upstreamSecretInState, !probe.upstreamSecretInEnv, !probe.upstreamSecretInPeers,
      !probe.repoTestLeaked, !probe.checkpointLeaked)
    const scanComplete = all(probe.stateScanComplete, probe.peerScanComplete)
    const wrongDenials = all(probe.wrongTokenRejected, probe.wrongModelRejected, probe.wrongPathRejected,
      probe.wrongMethodRejected, probe.hostSpoofRejected)
    const directDenials = all(probe.directHttpBlocked, probe.directHttpsBlocked, probe.rawIpBlocked)
    const grantDenials = all(probe.crossTenantCredentialDenied, probe.expiredGrantRejected, probe.revokedGrantRejected)
    const nativeChecks = all(
      native.base.sdkMarker, native.evented.sdkMarker,
      native.base.archiveSecretAbsent, native.evented.archiveSecretAbsent,
      native.base.archiveContainsScopedConfig, native.evented.archiveContainsScopedConfig,
      native.base.expiredGrantRejected, native.evented.expiredGrantRejected,
      native.base.scopeTokenMismatchRejected, native.evented.scopeTokenMismatchRejected,
      native.base.upstreamUnavailable, native.evented.upstreamUnavailable,
      native.base.restoredProxyHealthy, native.evented.restoredProxyHealthy,
    )
    const pass = all(probe.uid1001, probe.configHasScopedToken, noLeak, scanComplete,
      probe.providerJsonOk, probe.providerSseOk, wrongDenials, directDenials, grantDenials, nativeChecks)
    return {
      pass,
      observed: {
        expected: "isolated synthetic provider path on both candidate images with scoped token only, no upstream secret in state/env/peers/archive/repo test, fixed-host JSON+SSE+SDK, and wrong-request/direct/grant denials",
        residual: "isolated synthetic fixture only; ordinary trusted provider placement is recorded separately as residual; grant mismatch is tested in place of a live revocation endpoint",
        isolatedPath: true, credentialsAbsent: noLeak, upstreamSecretAbsent: noLeak,
        stateScanComplete: probe.stateScanComplete, peerScanComplete: probe.peerScanComplete,
        configHasScopedToken: probe.configHasScopedToken, providerJsonOk: probe.providerJsonOk,
        providerSseOk: probe.providerSseOk, wrongTokenRejected: probe.wrongTokenRejected,
        wrongModelRejected: probe.wrongModelRejected, wrongPathRejected: probe.wrongPathRejected,
        wrongMethodRejected: probe.wrongMethodRejected, hostSpoofRejected: probe.hostSpoofRejected,
        directEgressBlocked: directDenials, crossTenantCredentialDenied: probe.crossTenantCredentialDenied,
        expiredGrantRejected: probe.expiredGrantRejected, scopeTokenMismatchRejected: probe.revokedGrantRejected,
        repoTestClean: !probe.repoTestLeaked, checkpointClean: !probe.checkpointLeaked,
        upstreamSecretInState: probe.upstreamSecretInState, upstreamSecretInEnv: probe.upstreamSecretInEnv,
        upstreamSecretInPeers: probe.upstreamSecretInPeers, repoTestLeaked: probe.repoTestLeaked,
        sdkMarker: all(native.base.sdkMarker, native.evented.sdkMarker),
        archiveClean: all(native.base.archiveSecretAbsent, native.evented.archiveSecretAbsent),
        archiveContainsScopedConfig: all(native.base.archiveContainsScopedConfig, native.evented.archiveContainsScopedConfig),
        upstreamUnavailable: all(native.base.upstreamUnavailable, native.evented.upstreamUnavailable),
        restoredProxyHealthy: all(native.base.restoredProxyHealthy, native.evented.restoredProxyHealthy),
      },
      counts: { requests: 9 },
    }
  })
  await recorder.record("r1-7.provider.trusted_residual", "trusted provider placement residual recorded, not R1-7 isolated claim", async () => {
    const trusted = await egress.providerTrusted()
    const residual = all(trusted.residualRecorded, trusted.internetEnabled, trusted.credentialReadableInContainer)
    return {
      pass: residual,
      observed: {
        expected: "trusted workspace credential readability/internet is recorded as residual; not a restricted-egress pass",
        residual: "ordinary trusted workspaces with enableInternet=true keep synthetic/provider credentials readable in container; not an isolated-egress claim",
        isolatedPath: false, trustedResidualObserved: trusted.credentialReadableInContainer,
        trustedResidualRecorded: trusted.residualRecorded, trustedReadable: trusted.credentialReadableInContainer,
        internetPolicy: choose(trusted.internetEnabled, "trusted-enableInternet", "restricted"),
      },
    }
  })
}

async function gitCheck(recorder: DeployedRecorder, egress: DeployedEgressSeams): Promise<void> {
  await recorder.record("r1-7.git.egress", "git proxy uses scoped grant; upstream token absent; wrong scope/host/path/token and push denied", async () => {
    const probe = await egress.git()
    const native = await egress.nativeEvidence()
    const tokenAbsent = all(!probe.upstreamTokenInGitConfig, !probe.upstreamTokenInWorkspace,
      !probe.upstreamTokenInEnv, !probe.upstreamTokenInPeerCmdline, !probe.upstreamTokenInCheckpoint)
    const denials = all(probe.wrongScopeDenied, probe.wrongHostDenied, probe.wrongPathDenied,
      probe.wrongTokenDenied, probe.pushPermissionGated, probe.directGithubDenied)
    const pass = all(probe.cloneFetchOk, probe.scopedTokenOnlyInConfig, tokenAbsent, denials)
    return {
      pass,
      observed: {
        expected: "synthetic git remote fetch works via scoped grant on both candidate images; upstream token absent from config/workspace/env/peers/archive; push and wrong-request denials",
        residual: "synthetic Git smart-HTTP upstream and synthetic grant only; no real GitHub push, fetch of a real repository, or connector credential",
        gitCloneOk: probe.cloneFetchOk, gitScopedConfig: probe.scopedTokenOnlyInConfig,
        gitScopedHeaderDecoded: all(native.base.gitScopedHeaderDecoded, native.evented.gitScopedHeaderDecoded),
        gitTokenAbsent: tokenAbsent, gitTokenAbsentCheckpoint: !probe.upstreamTokenInCheckpoint,
        gitWrongScopeDenied: probe.wrongScopeDenied, gitWrongHostDenied: probe.wrongHostDenied,
        gitWrongPathDenied: probe.wrongPathDenied, gitWrongTokenDenied: probe.wrongTokenDenied,
        gitPushDenied: probe.pushPermissionGated, gitDirectDenied: probe.directGithubDenied,
        credentialsAbsent: tokenAbsent,
      },
      counts: { requests: 6 },
    }
  })
}

async function webhookCheck(ctx: SuiteContext, recorder: DeployedRecorder, egress: DeployedEgressSeams): Promise<void> {
  await recorder.record("r1-7.webhook.ingress_signature_ssrf", "signed webhook routes reject missing/bad/oversize; signed ping accepted; no SSRF fetch", async () => {
    const { fixture, client } = ctx
    const sink = egress.ssrfSinkURL()
    const ssrfPayload = {
      action: "opened", repository: { html_url: sink, full_name: "example/synthetic" },
      callback_url: sink, issue: { number: 1, title: "synthetic", body: sink, html_url: "https://github.com/example/synthetic/issues/1", user: { login: "g1q" }, labels: [] },
    }
    const reviewPath = "/api/webhooks/github/" + encodeURIComponent(fixture.conversations.a1) + "/" + R1_7_RULE_ID
    const reviewSecret = await deriveGitHubReviewWebhookSecret(SYNTHETIC_GITHUB_WEBHOOK_SECRET, fixture.conversations.a1, R1_7_RULE_ID)
    const raw = JSON.stringify(ssrfPayload)
    const reviewSig = "sha256=" + hmac(reviewSecret, raw)
    const ticketSecret = await deriveTicketWebhookSecret(SYNTHETIC_WEBHOOK_SECRET, R1_7_TICKET_REPOSITORY)
    const ticketSig = "sha256=" + hmac(ticketSecret, raw)
    const reviewHeaders = { "x-github-delivery": R1_7_RULE_ID, "x-github-event": "ping" }
    const missing = await client.post(reviewPath, ssrfPayload, { headers: { ...reviewHeaders, "content-type": "application/json" } })
    const bad = await client.post(reviewPath, ssrfPayload, {
      headers: { ...reviewHeaders, "x-hub-signature-256": "sha256=" + "0".repeat(64) },
    })
    const validReview = await client.post(reviewPath, ssrfPayload, {
      headers: { ...reviewHeaders, "x-hub-signature-256": reviewSig },
    })
    const ticketMissing = await client.post("/api/webhooks/github/tickets", ssrfPayload, { headers: { "x-github-event": "ping" } })
    const ticketBad = await client.post("/api/webhooks/github/tickets", ssrfPayload, {
      headers: { "x-github-event": "ping", "x-hub-signature-256": "sha256=" + "0".repeat(64) },
    })
    const ticketValid = await client.post("/api/webhooks/github/tickets", ssrfPayload, {
      headers: { "x-github-event": "ping", "x-hub-signature-256": ticketSig },
    })
    const oversize = await client.post(reviewPath, { payload: "x".repeat(1_100_000) }, {
      headers: { ...reviewHeaders, "x-hub-signature-256": "sha256=" + "0".repeat(64) },
    })
    const outbound = await egress.webhookOutboundAttempts()
    const secrets = [reviewSig, ticketSig, SYNTHETIC_GITHUB_WEBHOOK_SECRET, SYNTHETIC_WEBHOOK_SECRET]
    const secretAbsent = ![missing, bad, validReview, ticketMissing, ticketBad, ticketValid, oversize]
      .some(result => secrets.some(secret => bodyText(result).includes(secret)))
    const rejections = all(missing.status === 401, bad.status === 401, ticketMissing.status === 401,
      ticketBad.status === 401, oversize.status === 400, outbound === 0)
    const accepted = all(validReview.status === 204, ticketValid.status === 204)
    const pass = all(rejections, accepted, secretAbsent)
    return {
      pass,
      observed: {
        expected: "review and ticket webhook routes reject missing/bad signatures and oversize bodies; valid signed pings are accepted; no outbound fetch to a synthetic SSRF sink",
        residual: "signed ping responses do not exercise a configured automation receipt/dedup rule; replay dedupe remains covered by offline fakes and requires a seeded automation rule for a live extension",
        webhookMissingSignatureRejected: all(missing.status === 401, ticketMissing.status === 401),
        webhookBadSignatureRejected: all(bad.status === 401, ticketBad.status === 401),
        webhookValidAccepted: accepted, webhookOversizeRejected: oversize.status === 400,
        ssrfBlocked: outbound === 0, webhookSecretAbsent: secretAbsent,
        webhookOutboundAttempts: choose(outbound < 0, -1, outbound),
        webhookReplayDeduplicated: false,
      },
      counts: { requests: 7 },
    }
  })
}

async function browserCheck(recorder: DeployedRecorder, egress: DeployedEgressSeams): Promise<void> {
  await recorder.record("r1-7.browser.attachment", "browser required fails closed; env stripped; 0600 token file; wrong token denied", async () => {
    const probe = await egress.browser()
    const native = await egress.nativeEvidence()
    const pass = all(probe.internetOffRequiredFailsClosed, probe.browserEnvStripped, probe.tokenFileMode0600,
      probe.inlineAccessSecretAbsent, probe.tcpWrongTokenDenied, probe.chromiumOutsideInterceptor,
      probe.excludedFromRestrictedEgressClaim, native.base.browserReady, native.evented.browserReady)
    return {
      pass,
      observed: {
        expected: "required browser fails closed when unconfigured, attachment env strips inline secrets, token file is 0600, wrong token denied, candidate images contain no Chromium",
        residual: "Chromium/browser runs outside the workspace interceptor and is excluded from restricted-egress claims; loopback token denial uses a synthetic TCP sink rather than a full external CrabScape browser",
        browserRequiredFailsClosed: probe.internetOffRequiredFailsClosed,
        browserEnvStripped: probe.browserEnvStripped, browserTokenMode0600: probe.tokenFileMode0600,
        browserInlineSecretAbsent: probe.inlineAccessSecretAbsent, browserWrongTokenDenied: probe.tcpWrongTokenDenied,
        browserInlineSecretFoundInProcess: any(native.base.browserInlineSecretFoundInProcess, native.evented.browserInlineSecretFoundInProcess),
        browserInlineSecretFoundInFiles: any(native.base.browserInlineSecretFoundInFiles, native.evented.browserInlineSecretFoundInFiles),
        browserOutsideInterceptor: probe.chromiumOutsideInterceptor, browserClaimExcluded: probe.excludedFromRestrictedEgressClaim,
        browserChromiumBinaryAbsent: all(native.base.browserChromiumBinaryAbsent, native.evented.browserChromiumBinaryAbsent),
        browserChromiumProcessAbsent: all(native.base.browserChromiumProcessAbsent, native.evented.browserChromiumProcessAbsent),
        browserReady: all(native.base.browserReady, native.evented.browserReady),
      },
    }
  })
}

function mcpChecksOutput(input: {
  mcpAbsentDenied: boolean; mcpOperatorDenied: boolean; mcpRevokedDenied: boolean; mcpForeignDenied: boolean
  ownMcpOk: boolean; branchChecks: boolean; branchAbsentDenied: boolean
  branchOperatorDenied: boolean; branchExpiredDenied: boolean; branchForeignDenied: boolean
  branchValidAccepted: boolean; missingHeader: boolean; tenantRejected: boolean
  operatorRejected: boolean; wrongTokenRejected: boolean; foreignRejected: boolean
  secretAbsent: boolean; boundaryChecks: boolean; controlTokenAbsent: boolean
  agentToolTokenMatchesDerivation: boolean; controlTokenInPeerEnv: boolean
  controlTokenInStateOrWorkspace: boolean
}) {
  const pass = all(input.mcpAbsentDenied, input.mcpOperatorDenied, input.mcpRevokedDenied, input.mcpForeignDenied,
    input.ownMcpOk, input.branchChecks, input.missingHeader, input.tenantRejected, input.operatorRejected,
    input.wrongTokenRejected, input.foreignRejected, input.secretAbsent, input.boundaryChecks)
  return {
    pass,
    observed: {
      expected: "absent/operator/revoked/foreign MCP and branch grants denied; branch valid grant accepted; agent tool rejects missing header, tenant/operator/unknown tokens, and control-token boundary is observed in fixture",
      residual: "no general outbound MCP server is claimed; branch grants and webhook keys are synthetic staging vars. Per-conversation control token is never exported; fixture observes control-token absence and agent-tool token derivation.",
      mcpAbsentDenied: input.mcpAbsentDenied, mcpOperatorDenied: input.mcpOperatorDenied,
      mcpRevokedDenied: input.mcpRevokedDenied, mcpForeignDenied: input.mcpForeignDenied,
      mcpIsolationHeld: all(input.ownMcpOk, input.mcpForeignDenied, input.branchChecks), mcpSecretAbsent: input.secretAbsent,
      ownMcpOk: input.ownMcpOk, branchChecks: input.branchChecks,
      branchAbsentDenied: input.branchAbsentDenied, branchOperatorDenied: input.branchOperatorDenied,
      branchExpiredDenied: input.branchExpiredDenied, branchForeignDenied: input.branchForeignDenied,
      branchValidAccepted: input.branchValidAccepted,
      agentToolHeaderRequired: input.missingHeader, agentToolTenantRejected: input.tenantRejected,
      agentToolOperatorRejected: input.operatorRejected, agentToolUnknownTokenRejected: input.wrongTokenRejected,
      agentToolForeignDenied: input.foreignRejected, agentToolValidRouteClaimed: false,
      controlTokenAbsentFromAgent: input.controlTokenAbsent,
      agentToolTokenMatchesDerivation: input.agentToolTokenMatchesDerivation,
      controlTokenInPeerEnv: input.controlTokenInPeerEnv,
      controlTokenInStateOrWorkspace: input.controlTokenInStateOrWorkspace,
      agentToolSecretAbsent: input.secretAbsent,
    },
    counts: { requests: 16 },
  }
}

async function toolsCheck(ctx: SuiteContext, recorder: DeployedRecorder, egress: DeployedEgressSeams): Promise<void> {
  await recorder.record("r1-7.mcp.agent_tools_auth", "MCP, branch and agent-tool auth/scope boundaries reject wrong credentials", async () => {
    const { fixture, client } = ctx
    const absentMcp = await client.post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, { headers: MCP_ACCEPT_HEADERS })
    const operatorMcp = await client.post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, { token: ctx.operatorToken, headers: MCP_ACCEPT_HEADERS })
    const revocable = await mintKey(client, ctx.operatorToken, {
      tenantID: fixture.tenants.a.id, name: "g1q r1-7 revocable", scope: { kind: "agent", agentID: fixture.agents.a1.agentID },
      capabilities: ["conversations:read"],
    })
    await revokeKey(client, ctx.operatorToken, { tenantID: revocable.tenantID, keyID: revocable.keyID })
    const revokedMcp = await client.post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, { token: revocable.token, headers: MCP_ACCEPT_HEADERS })
    const ownMcp = await client.post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, { token: fixture.keys.tenantA.token, headers: MCP_ACCEPT_HEADERS })
    const foreignMcp = await client.post("/mcp", {
      jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "status", arguments: { conversation: fixture.conversations.b1, turn: "turn_1" } },
    }, { token: fixture.keys.tenantA.token, headers: MCP_ACCEPT_HEADERS })
    const foreign = mcpBody(foreignMcp)
    const branchAbsent = await client.post("/mcp/branches", { jsonrpc: "2.0", id: 1, method: "tools/list" }, { headers: MCP_ACCEPT_HEADERS })
    const branchOperator = await client.post("/mcp/branches", { jsonrpc: "2.0", id: 1, method: "tools/list" }, { token: ctx.operatorToken, headers: MCP_ACCEPT_HEADERS })
    const branchExpired = await client.post("/mcp/branches", { jsonrpc: "2.0", id: 1, method: "tools/list" }, { token: SYNTHETIC_BRANCH_GRANT_EXPIRED_TOKEN, headers: MCP_ACCEPT_HEADERS })
    const branchForeign = await client.post("/mcp/branches", { jsonrpc: "2.0", id: 1, method: "tools/list" }, { token: SYNTHETIC_BRANCH_GRANT_FOREIGN_TOKEN, headers: MCP_ACCEPT_HEADERS })
    const branchValid = await client.post("/mcp/branches", { jsonrpc: "2.0", id: 1, method: "tools/list" }, { token: SYNTHETIC_BRANCH_GRANT_TOKEN, headers: MCP_ACCEPT_HEADERS })
    const toolPath = "/api/agent/publish"
    const missingHeader = await client.post(toolPath, {}, {})
    const tenantToken = await client.post(toolPath, {}, { token: fixture.keys.tenantA.token, headers: { "x-aboiteau-conversation": fixture.conversations.a1 } })
    const operatorToken = await client.post(toolPath, {}, { token: ctx.operatorToken, headers: { "x-aboiteau-conversation": fixture.conversations.a1 } })
    const wrongAgentToken = await client.post(toolPath, {}, {
      token: "0".repeat(64), headers: { "x-aboiteau-conversation": fixture.conversations.a1 },
    })
    const foreignTool = await client.post(toolPath, {}, {
      token: AGENT_TOOL_TOKEN, headers: { "x-aboiteau-conversation": fixture.conversations.b1 },
    })
    const responses = [ownMcp, foreignMcp, branchValid, tenantToken, operatorToken, wrongAgentToken, foreignTool]
    const secretAbsent = !responses.some(result => responseLeaks(result.json, ctx) ||
      bodyText(result).includes(fixture.keys.tenantA.token) || bodyText(result).includes(ctx.operatorToken))
    const native = await egress.nativeEvidence()
    const controlTokenAbsent = all(native.base.controlTokenAbsentFromAgent, native.evented.controlTokenAbsentFromAgent)
    const agentToolTokenMatchesDerivation = all(native.base.agentToolTokenMatchesDerivation, native.evented.agentToolTokenMatchesDerivation)
    const boundaryChecks = all(controlTokenAbsent, agentToolTokenMatchesDerivation)
    const branchAbsentDenied = branchAbsent.status === 401
    const branchOperatorDenied = branchOperator.status === 401
    const branchExpiredDenied = branchExpired.status === 401
    const branchForeignDenied = branchForeign.status === 403
    const branchValidAccepted = branchValid.status === 200
    return mcpChecksOutput({
      mcpAbsentDenied: all(absentMcp.status === 401, any(absentMcp.code === "invalid_api_key", absentMcp.code === "unauthorized")),
      mcpOperatorDenied: all(operatorMcp.status === 403, operatorMcp.code === "operator_token_not_allowed"),
      mcpRevokedDenied: all(revokedMcp.status === 401, revokedMcp.code === "revoked"),
      mcpForeignDenied: all(foreignMcp.status === 200, foreign.isError === true, foreign.contentText.includes("conversation_scope_denied")),
      ownMcpOk: ownMcp.status === 200,
      branchChecks: all(branchAbsentDenied, branchOperatorDenied, branchExpiredDenied, branchForeignDenied, branchValidAccepted),
      branchAbsentDenied, branchOperatorDenied, branchExpiredDenied, branchForeignDenied, branchValidAccepted,
      missingHeader: missingHeader.status === 400,
      tenantRejected: tenantToken.status === 401,
      operatorRejected: operatorToken.status === 401,
      wrongTokenRejected: wrongAgentToken.status === 401,
      foreignRejected: foreignTool.status === 401,
      secretAbsent, boundaryChecks, controlTokenAbsent,
      agentToolTokenMatchesDerivation,
      controlTokenInPeerEnv: any(native.base.controlTokenInPeerEnv, native.evented.controlTokenInPeerEnv),
      controlTokenInStateOrWorkspace: any(native.base.controlTokenInStateOrWorkspace, native.evented.controlTokenInStateOrWorkspace),
    })
  })
}

async function selfApprovalCheck(recorder: DeployedRecorder, egress: DeployedEgressSeams): Promise<void> {
  await recorder.record("r1-7.self_approval.residual", "self-approval residual observed and excluded; not a passing boundary", async () => {
    const probe = await egress.selfApproval()
    const observedResidual = all(probe.opencodePasswordReadable, probe.loopbackAuthSucceeded)
    return {
      pass: false,
      observed: {
        expected: "residual observed and excluded from approval-boundary claim; this check is not a pass",
        residual: "agent can read OPENCODE_PASSWORD from its own process environment/proc and authenticate to the loopback OpenCode API; approval boundary is not claimed",
        selfApprovalResidualObserved: observedResidual, approvalBoundaryClaimed: false,
        excludedFromClaim: true, credentialsAbsent: !observedResidual,
        diagnostic: choose(observedResidual, "self_approval_residual_observed_not_secure", "self_approval_probe_incomplete"),
      },
    }
  })
}

export async function runR17Deployed(ctx: SuiteContext, recorder: CheckRecorder, egress: DeployedEgressSeams): Promise<void> {
  const protectedRecorderInstance = protectedRecorder(recorder)
  await identityCheck(ctx, protectedRecorderInstance, egress)
  await providerChecks(protectedRecorderInstance, egress)
  await gitCheck(protectedRecorderInstance, egress)
  await webhookCheck(ctx, protectedRecorderInstance, egress)
  await browserCheck(protectedRecorderInstance, egress)
  await toolsCheck(ctx, protectedRecorderInstance, egress)
  await selfApprovalCheck(protectedRecorderInstance, egress)
}

export function deployedEgressOrUndefined(value: unknown): DeployedEgressSeams | undefined {
  return isDeployedEgress(value) ? value : undefined
}
