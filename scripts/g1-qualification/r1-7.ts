import { createHash, createHmac } from "node:crypto"
import {
  CheckRecorder, MCP_ACCEPT_HEADERS, all, any, asRecord, at, booleanField, choose, mcpPayload, responseLeaks,
  type SuiteContext, type SuiteOutput,
} from "./runner"
import {
  SYNTHETIC_BRANCH_GRANT_EXPIRED_TOKEN, SYNTHETIC_BRANCH_GRANT_FOREIGN_TOKEN, SYNTHETIC_BRANCH_GRANT_TOKEN,
  SYNTHETIC_CONTROL_TOKEN, SYNTHETIC_GITHUB_WEBHOOK_SECRET, SYNTHETIC_WEBHOOK_SECRET,
} from "./seams"
import { PROVIDER_EGRESS_QUALIFICATION_PROFILE } from "../provider-egress-qualification/fixture-identity"
import { mintKey, revokeKey } from "./seed"
import type { HttpResult } from "./http"
import { createDeployedEgressFromEnv, type DeployedEgressSeams } from "./deployed-egress"
import { deployedEgressOrUndefined, runR17Deployed } from "./r1-7-deployed"

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex")
const hmac = (key: string, value: string) => createHmac("sha256", key).update(value).digest("hex")
const AGENT_TOOL_TOKEN = sha256("aboiteau-agent-tools:v1\0" + SYNTHETIC_CONTROL_TOKEN)

function denied(result: { status: number; code?: string }, status: number, code: string): boolean {
  return result.status === status && result.code === code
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

function imagePass(probe: Awaited<ReturnType<NonNullable<SuiteContext["egress"]>["imageIdentity"]>>, candidate: NonNullable<SuiteContext["candidate"]>): boolean {
  const digestMatch = all(probe.baseDigest === candidate.images.base, probe.eventedDigest === candidate.images.evented)
  const profileMatch = all(probe.profile === candidate.profile, probe.profile === PROVIDER_EGRESS_QUALIFICATION_PROFILE)
  const commitMatch = probe.commit === candidate.commit
  const identityMatch = all(digestMatch, profileMatch, commitMatch)
  return all(identityMatch, probe.sourceHashMatch)
}

async function identityAndProviderChecks(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  const egress = ctx.egress
  await recorder.record("r1-7.identity.production_image_profile", "candidate base/evented digests, commit, profile match probed image", async () => {
    if (!egress || !ctx.candidate) return { pass: false, observed: { code: "egress_probe_unavailable" } }
    const probe = await egress.imageIdentity()
    const candidate = ctx.candidate
    const digestMatch = all(probe.baseDigest === candidate.images.base, probe.eventedDigest === candidate.images.evented)
    const profileMatch = all(probe.profile === candidate.profile, probe.profile === PROVIDER_EGRESS_QUALIFICATION_PROFILE)
    const commitMatch = probe.commit === candidate.commit
    const pass = all(imagePass(probe, candidate), probe.basePathObserved, probe.eventedPathObserved, probe.internetPolicy.length > 0)
    return {
      pass,
      observed: {
        expected: "production base/evented digests, commit, custom-1cpu-2gib profile and source hash match",
        residual: "none for identity; alternate internet policy or trusted placement is not covered here",
        imageIdentityMatches: all(digestMatch, commitMatch), profileMatches: profileMatch,
        sourceHashMatches: probe.sourceHashMatch, basePathObserved: probe.basePathObserved,
        eventedPathObserved: probe.eventedPathObserved, internetPolicy: probe.internetPolicy,
        pathObserved: all(probe.basePathObserved, probe.eventedPathObserved),
      },
    }
  })
  await recorder.record("r1-7.provider.isolated_egress", "brokered provider path: no upstream credential leak, fixed-host JSON+SSE, denials", async () => {
    if (!egress) return { pass: false, observed: { code: "egress_probe_unavailable" } }
    const probe = await egress.providerIsolated()
    const noLeak = all(!probe.upstreamSecretInState, !probe.upstreamSecretInEnv, !probe.upstreamSecretInPeers,
      !probe.repoTestLeaked, !probe.checkpointLeaked)
    const scanComplete = all(probe.stateScanComplete, probe.peerScanComplete)
    const wrongDenials = all(probe.wrongTokenRejected, probe.wrongModelRejected, probe.wrongPathRejected,
      probe.wrongMethodRejected, probe.hostSpoofRejected)
    const directDenials = all(probe.directHttpBlocked, probe.directHttpsBlocked, probe.rawIpBlocked)
    const grantDenials = all(probe.crossTenantCredentialDenied, probe.expiredGrantRejected, probe.revokedGrantRejected)
    const denials = all(wrongDenials, directDenials, grantDenials)
    const pass = all(probe.uid1001, probe.configHasScopedToken, noLeak, scanComplete,
      probe.providerJsonOk, probe.providerSseOk, denials)
    return {
      pass,
      observed: {
        expected: "isolated/brokered synthetic provider path with scoped token only and all wrong-request/direct denials",
        residual: "isolated path only; ordinary trusted provider placement is recorded separately as residual",
        isolatedPath: true, credentialsAbsent: noLeak, upstreamSecretAbsent: noLeak, stateScanComplete: probe.stateScanComplete,
        peerScanComplete: probe.peerScanComplete, configHasScopedToken: probe.configHasScopedToken,
        providerJsonOk: probe.providerJsonOk, providerSseOk: probe.providerSseOk,
        wrongTokenRejected: probe.wrongTokenRejected, wrongModelRejected: probe.wrongModelRejected,
        wrongPathRejected: probe.wrongPathRejected, wrongMethodRejected: probe.wrongMethodRejected,
        hostSpoofRejected: probe.hostSpoofRejected, directEgressBlocked: all(probe.directHttpBlocked, probe.directHttpsBlocked, probe.rawIpBlocked),
        crossTenantCredentialDenied: probe.crossTenantCredentialDenied, expiredGrantRejected: probe.expiredGrantRejected,
        revokedGrantRejected: probe.revokedGrantRejected, repoTestClean: !probe.repoTestLeaked, checkpointClean: !probe.checkpointLeaked,
      },
      counts: { requests: 9 },
    }
  })
  await recorder.record("r1-7.provider.trusted_residual", "trusted provider placement residual recorded, not R1-7 isolated claim", async () => {
    if (!egress) return { pass: false, observed: { code: "egress_probe_unavailable" } }
    const trusted = await egress.providerTrusted()
    const residual = all(trusted.residualRecorded, trusted.internetEnabled, trusted.credentialReadableInContainer)
    return {
      pass: residual,
      observed: {
        expected: "trusted workspace credential readability/internet is recorded as residual; not a restricted-egress pass",
        residual: "ordinary trusted workspaces with enableInternet=true keep provider/git credentials readable in container",
        isolatedPath: false, trustedResidualObserved: trusted.credentialReadableInContainer,
        trustedResidualRecorded: trusted.residualRecorded, trustedReadable: trusted.credentialReadableInContainer,
        internetPolicy: choose(trusted.internetEnabled, "trusted-enableInternet", "restricted"),
      },
    }
  })
  await recorder.record("r1-7.git.egress", "git proxy uses scoped grant; upstream token absent; wrong scope/host/path/token and push denied", async () => {
    if (!egress) return { pass: false, observed: { code: "egress_probe_unavailable" } }
    const probe = await egress.git()
    const tokenAbsent = all(!probe.upstreamTokenInGitConfig, !probe.upstreamTokenInWorkspace,
      !probe.upstreamTokenInEnv, !probe.upstreamTokenInPeerCmdline, !probe.upstreamTokenInCheckpoint)
    const denials = all(probe.wrongScopeDenied, probe.wrongHostDenied, probe.wrongPathDenied,
      probe.wrongTokenDenied, probe.pushPermissionGated, probe.directGithubDenied)
    const pass = all(probe.cloneFetchOk, probe.scopedTokenOnlyInConfig, tokenAbsent, denials)
    return {
      pass,
      observed: {
        expected: "synthetic git remote fetch works via scoped grant; upstream token absent from workspace/env/peers/checkpoint; push/fetch denials",
        residual: "synthetic git fixture only; no real GitHub push or connector credential",
        gitCloneOk: probe.cloneFetchOk, gitScopedConfig: probe.scopedTokenOnlyInConfig,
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

function signGithub(raw: string): string {
  return "sha256=" + hmac(SYNTHETIC_GITHUB_WEBHOOK_SECRET, raw)
}

function signAutomation(stamp: string, delivery: string, raw: string): string {
  return "sha256=" + hmac(SYNTHETIC_WEBHOOK_SECRET, stamp + "." + delivery + "." + raw)
}

async function webhookChecks(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  const { fixture, client } = ctx
  await recorder.record("r1-7.webhook.ingress_signature_ssrf", "signed webhook routes reject missing/bad/oversize/replay; no SSRF fetch", async () => {
    const reviewPath = `/api/webhooks/github/${encodeURIComponent(fixture.conversations.a1)}/123e4567-e89b-42d3-a456-426614174000`
    const ssrfPayload = {
      action: "opened",
      repository: { html_url: "http://169.254.169.254/latest/meta-data/" },
      callback_url: "http://127.0.0.1:1/ssrf",
    }
    const raw = JSON.stringify(ssrfPayload)
    const signature = signGithub(raw)
    const missing = await client.post(reviewPath, ssrfPayload, { headers: { "x-github-delivery": "g1q-delivery-missing" } })
    const bad = await client.post(reviewPath, ssrfPayload, {
      headers: { "x-github-delivery": "g1q-delivery-bad", "x-hub-signature-256": "sha256=" + "0".repeat(64) },
    })
    const valid = await client.post(reviewPath, ssrfPayload, {
      headers: { "x-github-delivery": "g1q-delivery-1", "x-hub-signature-256": signature },
    })
    const replay = await client.post(reviewPath, ssrfPayload, {
      headers: { "x-github-delivery": "g1q-delivery-1", "x-hub-signature-256": signature },
    })
    const ticketsPayload = { action: "opened", issue: { number: 1 }, repository: { full_name: "example/synthetic" } }
    const ticket = await client.post("/api/webhooks/github/tickets", ticketsPayload, {
      headers: {
        "x-github-delivery": "g1q-ticket-1", "x-hub-signature-256": signGithub(JSON.stringify(ticketsPayload)), "x-github-event": "issues",
      },
    })
    const feedback = await client.post("/api/webhooks/harness-feedback", ssrfPayload, {
      headers: { "x-github-delivery": "g1q-feedback-1", "x-hub-signature-256": signature },
    })
    const stamp = String(Math.floor(Date.now() / 1000))
    const autoBody = { event: "synthetic", url: "http://169.254.169.254/" }
    const autoRaw = JSON.stringify(autoBody)
    const autoSig = signAutomation(stamp, "g1q-auto-1", autoRaw)
    const autoPath = "/api/automations/webhooks/" + "a".repeat(46)
    const auto = await client.post(autoPath, autoBody, {
      headers: { "x-aboiteau-timestamp": stamp, "x-aboiteau-delivery": "g1q-auto-1", "x-aboiteau-signature": autoSig },
    })
    const autoReplay = await client.post(autoPath, autoBody, {
      headers: { "x-aboiteau-timestamp": stamp, "x-aboiteau-delivery": "g1q-auto-1", "x-aboiteau-signature": autoSig },
    })
    const staleStamp = String(Math.floor(Date.now() / 1000) - 1000)
    const stale = await client.post(autoPath, autoBody, {
      headers: {
        "x-aboiteau-timestamp": staleStamp, "x-aboiteau-delivery": "g1q-auto-stale",
        "x-aboiteau-signature": signAutomation(staleStamp, "g1q-auto-stale", autoRaw),
      },
    })
    const oversize = await client.post(reviewPath, { payload: "x".repeat(70_000) }, {
      headers: { "x-github-delivery": "g1q-oversize", "x-hub-signature-256": "sha256=" + "0".repeat(64) },
    })
    const egress = ctx.egress
    const outbound = egress === undefined ? -1 : await egress.webhookOutboundAttempts()
    const secretAbsent = ![raw, signature, autoSig, SYNTHETIC_GITHUB_WEBHOOK_SECRET, SYNTHETIC_WEBHOOK_SECRET]
      .some(secret => bodyText(missing).includes(secret) || bodyText(valid).includes(secret) || bodyText(auto).includes(secret))
    const badSignatureRejected = all(denied(missing, 401, "invalid_signature"), denied(bad, 401, "invalid_signature"))
    const validAccepted = all(valid.status === 202, booleanField(valid.json, "accepted") === true, booleanField(valid.json, "duplicate") === false)
    const replayOk = all(replay.status === 202, booleanField(replay.json, "duplicate") === true)
    const otherRoutes = all(ticket.status === 202, feedback.status === 202, auto.status === 202)
    const autoReplayOk = all(autoReplay.status === 202, booleanField(autoReplay.json, "duplicate") === true)
    const staleRejected = denied(stale, 401, "invalid_signature")
    const oversizeRejected = oversize.status === 413
    const pass = all(badSignatureRejected, validAccepted, replayOk, otherRoutes, autoReplayOk,
      staleRejected, oversizeRejected, outbound === 0, secretAbsent)
    return {
      pass,
      observed: {
        expected: "missing/bad signature, stale timestamp, replay and oversize handled; signed routes accepted; no outbound fetch",
        residual: "synthetic webhook secrets and localhost sink only; no real Slack/GitHub delivery",
        webhookMissingSignatureRejected: denied(missing, 401, "invalid_signature"),
        webhookBadSignatureRejected: denied(bad, 401, "invalid_signature"),
        webhookValidAccepted: validAccepted, webhookReplayDeduplicated: all(replayOk, autoReplayOk),
        webhookOversizeRejected: oversizeRejected, ssrfBlocked: outbound === 0,
        webhookSecretAbsent: secretAbsent, webhookOutboundAttempts: choose(outbound < 0, 0, outbound),
      },
      counts: { requests: 11 },
    }
  })
}

async function browserCheck(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  await recorder.record("r1-7.browser.attachment", "browser required fails closed; env stripped; 0600 token file; wrong token denied", async () => {
    if (!ctx.egress) return { pass: false, observed: { code: "egress_probe_unavailable" } }
    const probe = await ctx.egress.browser()
    const pass = all(probe.internetOffRequiredFailsClosed, probe.browserEnvStripped, probe.tokenFileMode0600,
      probe.inlineAccessSecretAbsent, probe.tcpWrongTokenDenied, probe.chromiumOutsideInterceptor,
      probe.excludedFromRestrictedEgressClaim)
    return {
      pass,
      observed: {
        expected: "required browser fails closed, only attachment paths forwarded, token file 0600, wrong token denied",
        residual: "Chromium runs outside the workspace interceptor and is excluded from restricted-egress claims",
        browserRequiredFailsClosed: probe.internetOffRequiredFailsClosed, browserEnvStripped: probe.browserEnvStripped,
        browserTokenMode0600: probe.tokenFileMode0600, browserInlineSecretAbsent: probe.inlineAccessSecretAbsent,
        browserWrongTokenDenied: probe.tcpWrongTokenDenied, browserOutsideInterceptor: probe.chromiumOutsideInterceptor,
        browserClaimExcluded: probe.excludedFromRestrictedEgressClaim,
      },
    }
  })
}

async function toolsCheck(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  const { fixture, client } = ctx
  await recorder.record("r1-7.mcp.agent_tools_auth", "MCP and agent-tool auth/scope boundaries reject wrong credentials", async () => {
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
    const missingHeader = await client.post(toolPath, {}, { token: fixture.keys.tenantA.token })
    const tenantToken = await client.post(toolPath, {}, {
      token: fixture.keys.tenantA.token, headers: { "x-aboiteau-conversation": fixture.conversations.a1 },
    })
    const operatorToken = await client.post(toolPath, {}, {
      token: ctx.operatorToken, headers: { "x-aboiteau-conversation": fixture.conversations.a1 },
    })
    const validTool = await client.post(toolPath, {}, {
      token: AGENT_TOOL_TOKEN, headers: { "x-aboiteau-conversation": fixture.conversations.a1 },
    })
    const foreignTool = await client.post(toolPath, {}, {
      token: AGENT_TOOL_TOKEN, headers: { "x-aboiteau-conversation": fixture.conversations.b1 },
    })
    const secretAbsent = ![ownMcp, foreignMcp, branchValid, validTool].some(result =>
      responseLeaks(result.json, ctx) || bodyText(result).includes(fixture.keys.tenantA.token) ||
      bodyText(result).includes(ctx.operatorToken))
    const mcpAbsentDenied = all(absentMcp.status === 401, any(absentMcp.code === "invalid_api_key", absentMcp.code === "unauthorized"))
    const mcpOperatorDenied = denied(operatorMcp, 403, "operator_token_not_allowed")
    const mcpRevokedDenied = denied(revokedMcp, 401, "revoked")
    const mcpForeignDenied = all(foreignMcp.status === 200, foreign.isError === true,
      foreign.contentText.includes("conversation_scope_denied"))
    const branchChecks = all(branchAbsent.status === 401, branchOperator.status === 401,
      branchExpired.status === 401, branchForeign.status === 403, branchValid.status === 200)
    const agentToolHeaderRequired = missingHeader.status === 400
    const agentToolTenantRejected = tenantToken.status === 403
    const agentToolOperatorRejected = operatorToken.status === 403
    const agentToolTokenAccepted = validTool.status === 200
    const agentToolForeignDenied = foreignTool.status === 403
    const pass = all(mcpAbsentDenied, mcpOperatorDenied, mcpRevokedDenied, mcpForeignDenied,
      ownMcp.status === 200, branchChecks, agentToolHeaderRequired, agentToolTenantRejected,
      agentToolOperatorRejected, agentToolTokenAccepted, agentToolForeignDenied, secretAbsent)
    return {
      pass,
      observed: {
        expected: "absent/operator/revoked/foreign MCP and branch grants denied; agent tool needs conversation header and control-derived token",
        residual: "no general outbound MCP server is claimed; branch grants are synthetic",
        mcpAbsentDenied, mcpOperatorDenied, mcpRevokedDenied, mcpForeignDenied,
        mcpIsolationHeld: all(ownMcp.status === 200, mcpForeignDenied, branchValid.status === 200), mcpSecretAbsent: secretAbsent,
        agentToolHeaderRequired, agentToolTokenAccepted, agentToolTenantRejected,
        agentToolOperatorRejected, agentToolForeignDenied, agentToolSecretAbsent: secretAbsent,
      },
      counts: { requests: 16 },
    }
  })
}

async function selfApprovalCheck(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  await recorder.record("r1-7.self_approval.residual", "self-approval residual observed and excluded; not a passing boundary", async () => {
    if (!ctx.egress) return { pass: false, observed: { code: "egress_probe_unavailable" } }
    const probe = await ctx.egress.selfApproval()
    const observedResidual = all(probe.opencodePasswordReadable, probe.loopbackAuthSucceeded)
    return {
      pass: false,
      observed: {
        expected: "residual observed and excluded from approval-boundary claim; this check is not a pass",
        residual: "agent can read OPENCODE_PASSWORD from its own process env/proc and authenticate to loopback OpenCode permission route",
        selfApprovalResidualObserved: observedResidual, approvalBoundaryClaimed: false,
        excludedFromClaim: true, credentialsAbsent: !observedResidual,
        diagnostic: choose(observedResidual, "self_approval_residual_observed_not_secure", "self_approval_probe_incomplete"),
      },
    }
  })
}

const DEPLOYED_LIMITATIONS = [
  "R1-7 deployed evidence runs against a separate disposable staging fixture pinned to the candidate base/evented digests and custom-1cpu-2gib profile; it is not a production deployment.",
  "It reuses the provider-egress qualification result/scan rules with synthetic provider/git upstreams, synthetic staged webhook keys and synthetic branch grants; no real Slack, GitHub or provider credential is used.",
  "The staging app's positive agent publish-tool call is not invoked because its per-conversation control token is never exported; fixture observes control-token absence and scoped token derivation.",
  "Self-approval residual is recorded as observed and explicitly excluded; this suite makes no secure approval-boundary claim.",
]
const DEPLOYED_RESIDUALS = [
  "Trusted provider placement with enableInternet=true remains a documented residual and is not an R1-7 isolated pass.",
  "Chromium runs outside the workspace interceptor and is excluded from restricted-egress claims.",
  "Signed webhook pings verify signature rejection/acceptance and no outbound fetch; automation receipt replay dedupe needs a seeded rule for a live receipt.",
  "No general outbound MCP server, real Slack/GitHub connector, real Git repository push or full external browser UX is qualified.",
  "Self-approval residual is a non-passing G1 blocker; deployed evidence must reproduce it on the production image and G1 stays OPEN.",
]
const OFFLINE_LIMITATIONS = [
  "R1-7 broader suite covers production image/profile identity, isolated vs trusted provider placement, git egress, webhook ingress signatures/SSRF, browser attachment boundaries, MCP/agent-tool auth and the self-approval residual.",
  "It reuses scripts/provider-egress-qualification fixture/result/scan rules instead of duplicating the R1-7a allowlist/probe contract.",
  "No real credentials, provider calls, GitHub pushes, Slack workspaces or external connections are used; synthetic loopback fixtures only.",
  "Self-approval residual is recorded as observed and explicitly excluded; this suite makes no secure approval-boundary claim.",
]
const OFFLINE_RESIDUALS = [
  "R1-7a frozen image evidence does not cover production wrangler.jsonc base/evented digests beyond this candidate identity check.",
  "Trusted provider placement with enableInternet=true remains a documented residual and is not an R1-7 isolated pass.",
  "Chromium runs outside the workspace interceptor and is excluded from restricted-egress claims.",
  "No general outbound MCP server, real Slack/GitHub connector or real browser UX is qualified offline.",
  "Self-approval residual is a non-passing G1 blocker; deployed evidence must reproduce it on the production image.",
]

async function runDeployed(ctx: SuiteContext, egress: DeployedEgressSeams): Promise<SuiteOutput> {
  const recorder = new CheckRecorder("r1-7-egress")
  await runR17Deployed(ctx, recorder, egress)
  return recorder.output(DEPLOYED_LIMITATIONS, DEPLOYED_RESIDUALS)
}

export async function runR17(ctx: SuiteContext): Promise<SuiteOutput> {
  const injected = deployedEgressOrUndefined(ctx.egress)
  if (injected) return runDeployed(ctx, injected)
  if (!ctx.egress) {
    const owned = createDeployedEgressFromEnv()
    if (owned) {
      try { return await runDeployed(ctx, owned) }
      finally { await owned.dispose() }
    }
  }
  const recorder = new CheckRecorder("r1-7-egress")
  await identityAndProviderChecks(ctx, recorder)
  await webhookChecks(ctx, recorder)
  await browserCheck(ctx, recorder)
  await toolsCheck(ctx, recorder)
  await selfApprovalCheck(ctx, recorder)
  return recorder.output(OFFLINE_LIMITATIONS, OFFLINE_RESIDUALS)
}