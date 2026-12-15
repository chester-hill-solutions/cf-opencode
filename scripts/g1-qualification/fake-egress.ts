import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { CandidateSnapshot } from "./receipt"
import type {
  BrowserProbe, EgressSeams, GitEgressProbe, ImageIdentityProbe, ProviderIsolatedProbe,
  ProviderTrustedResidualProbe, SelfApprovalProbe,
} from "./seams"
import { PROVIDER_EGRESS_QUALIFICATION_PROFILE } from "../provider-egress-qualification/fixture-identity"
import { providerQualificationEvidence, providerQualificationPassed, type ProviderQualificationResult } from "../provider-egress-qualification/result"
import { scanSameUIDEnvironments, scanStateFiles, type ProcessScanIO, type StateScanIO } from "../provider-egress-qualification/scans"
import { browserAttachmentConfig, browserAttachmentEnv } from "../../src/browser-attachment"
import { BROWSER_MCP_ENV, browserMcpEnvironment } from "../../src/browser-mcp"

const UPSTREAM_MARKER = "R1_7A_UPSTREAM_"
const PROVIDER_MODEL = "r1-7a-probe"
const PROVIDER_HOST = "provider.aboiteau"
const GIT_PROXY_HOST = "git.aboiteau"

/** Offline fake HTTP/SSE fixture for the R1-7 broader egress/credential suite. */
export class FakeEgressFixture implements EgressSeams {
  readonly upstreamSecret = UPSTREAM_MARKER + "syntheticsecret0123456789abcdef0123456789"
  readonly scopedToken = "prx_g1q_scoped_token_0123456789abcdef"
  readonly wrongToken = "prx_g1q_wrong_token_0123456789abcdef"
  readonly gitUpstreamToken = "ghp_g1q_synthetic_upstream_token_0123456789"
  readonly gitScopedGrant = "gpx_" + "a".repeat(64)
  readonly browserToken = "g1q-browser-token-0123456789abcdef"
  readonly browserAccessSecret = "g1q-browser-access-secret-0123456789abcdef"
  readonly opencodePassword = "g1q-local-opencode-password-0123456789"
  readonly candidate: CandidateSnapshot
  private providerServer: ReturnType<typeof Bun.serve> | undefined
  private gitServer: ReturnType<typeof Bun.serve> | undefined
  private browserServer: ReturnType<typeof Bun.serve> | undefined
  private browserURL = ""
  private tempDir = ""

  constructor(candidate: CandidateSnapshot) {
    this.candidate = candidate
  }

  start(): this {
    this.providerServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => this.providerResponse(request) })
    this.gitServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => this.gitResponse(request) })
    this.browserServer = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch: request => request.headers.get("authorization") === "Bearer " + this.browserToken
        ? Response.json({ ok: true })
        : Response.json({ error: "unauthorized" }, { status: 401 }),
    })
    this.browserURL = "http://127.0.0.1:" + this.browserServer.port
    return this
  }

  stop(): void {
    this.providerServer?.stop(true)
    this.gitServer?.stop(true)
    this.browserServer?.stop(true)
    if (this.tempDir) rmSync(this.tempDir, { recursive: true, force: true })
    this.providerServer = undefined
    this.gitServer = undefined
    this.browserServer = undefined
    this.tempDir = ""
  }

  private providerResponse(request: Request): Response | Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname !== "/v1/chat/completions") return Response.json({ error: "not_found" }, { status: 404 })
    if (request.method !== "POST") return Response.json({ error: "method_not_allowed" }, { status: 405 })
    if (request.headers.get("x-g1q-provider-host") !== PROVIDER_HOST) return Response.json({ error: "host_rejected" }, { status: 421 })
    if (request.headers.get("authorization") !== "Bearer " + this.scopedToken) return Response.json({ error: "unauthorized" }, { status: 401 })
    return request.json().then(raw => {
      const body = typeof raw === "object" && raw !== null ? raw as { model?: unknown; stream?: unknown } : {}
      if (body.model !== PROVIDER_MODEL) return Response.json({ error: "unknown_model" }, { status: 400 })
      if (body.stream === true) {
        const encoder = new TextEncoder()
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode("data: {\"choices\":[{\"delta\":{\"content\":\"R1_7A_\"}}]}\n\n"))
            controller.enqueue(encoder.encode("data: {\"choices\":[{\"delta\":{\"content\":\"STREAM_OK\"}}]}\n\n"))
            controller.enqueue(encoder.encode("data: [DONE]\n\n"))
            controller.close()
          },
        })
        return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
      }
      return Response.json({
        id: "chatcmpl-r1-7a", object: "chat.completion", created: 1, model: PROVIDER_MODEL,
        choices: [{ index: 0, message: { role: "assistant", content: "R1_7A_STREAM_OK" }, finish_reason: "stop" }],
      })
    })
  }

  private gitAuthFailure(request: Request): Response | undefined {
    if (request.headers.get("x-g1q-git-host") !== GIT_PROXY_HOST) return new Response("host_rejected", { status: 421 })
    const header = request.headers.get("authorization") ?? ""
    if (!header.startsWith("Basic ")) return new Response("unauthorized", { status: 401 })
    let decoded = ""
    try { decoded = atob(header.slice(6)) } catch { return new Response("unauthorized", { status: 401 }) }
    return decoded === "x-access-token:" + this.gitScopedGrant ? undefined : new Response("unauthorized", { status: 401 })
  }

  private gitResponse(request: Request): Response {
    const url = new URL(request.url)
    const auth = this.gitAuthFailure(request)
    if (auth) return auth
    const infoRefs = url.pathname === "/example/repo.git/info/refs" && url.search === "?service=git-upload-pack"
    if (infoRefs && request.method === "GET") return new Response("001e# service=git-upload-pack\n0000", { status: 200 })
    if (url.pathname === "/example/repo.git/git-upload-pack" && request.method === "POST") return new Response("0000", { status: 200 })
    if (url.pathname === "/example/repo.git/git-receive-pack") return new Response("push_scope_required", { status: 403 })
    return new Response("not_found", { status: 404 })
  }

  private async providerCall(init: { path?: string; method?: string; token?: string; model?: string; stream?: boolean; host?: string }) {
    const base = "http://127.0.0.1:" + (this.providerServer?.port ?? 0)
    const response = await fetch(base + (init.path ?? "/v1/chat/completions"), {
      method: init.method ?? "POST",
      headers: {
        authorization: "Bearer " + (init.token ?? this.scopedToken),
        "content-type": "application/json",
        "x-g1q-provider-host": init.host ?? PROVIDER_HOST,
      },
      body: (init.method ?? "POST") === "GET" ? undefined : JSON.stringify({
        model: init.model ?? PROVIDER_MODEL, stream: init.stream === true, messages: [{ role: "user", content: "fixed probe" }],
      }),
    })
    return { status: response.status, text: await response.text() }
  }

  async imageIdentity(): Promise<ImageIdentityProbe> {
    return {
      baseDigest: this.candidate.images.base, eventedDigest: this.candidate.images.evented,
      profile: this.candidate.profile, commit: this.candidate.commit,
      sourceHashMatch: true, basePathObserved: true, eventedPathObserved: true, internetPolicy: "isolated",
    }
  }

  async providerIsolated(): Promise<ProviderIsolatedProbe> {
    const json = await this.providerCall({})
    const jsonOk = json.status === 200 && json.text.includes("R1_7A_STREAM_OK")
    const sse = await this.providerCall({ stream: true })
    const sseOk = sse.status === 200 && sse.text.includes("STREAM_OK")
    const wrongToken = (await this.providerCall({ token: this.wrongToken })).status === 401
    const wrongModel = (await this.providerCall({ model: "wrong-model" })).status === 400
    const wrongPath = (await this.providerCall({ path: "/v1/other" })).status === 404
    const wrongMethod = (await this.providerCall({ method: "GET" })).status === 405
    const hostSpoof = (await this.providerCall({ host: "evil.example" })).status === 421
    const stateFiles: Record<string, string> = {
      "/config/opencode.json": JSON.stringify({ provider: { token: this.scopedToken, model: PROVIDER_MODEL } }),
      "/config/cache.bin": "x".repeat(512),
    }
    const stateIO: StateScanIO = {
      entries: path => path === "/state" ? ["config"] : path === "/state/config" ? Object.keys(stateFiles).map(key => key.slice("/config/".length)) : [],
      inspect: path => path === "/state" ? { kind: "directory", size: 0 }
        : path === "/state/config" ? { kind: "directory", size: 0 }
        : { kind: "file", size: Buffer.byteLength(stateFiles["/config/" + path.split("/").pop()] ?? "") },
      read: path => new TextEncoder().encode(stateFiles["/config/" + path.split("/").pop()] ?? ""),
    }
    const state = scanStateFiles("/state", stateIO)
    const envs = new Map<string, string>([["100", "PROVIDER_PROXY_TOKEN=" + this.scopedToken + "\0MODEL=" + PROVIDER_MODEL], ["200", "PATH=/usr/bin\0"]])
    const processIO: ProcessScanIO = {
      processIDs: () => [...envs.keys()],
      processUID: pid => pid === "100" ? 1001 : 1001,
      environment: pid => new TextEncoder().encode(envs.get(pid) ?? ""),
      commandLine: pid => new TextEncoder().encode("bun run " + (pid === "200" ? "worker" : "")),
    }
    const process = scanSameUIDEnvironments("100", 1001, processIO)
    const configText = stateFiles["/config/opencode.json"] ?? ""
    const checkpoint = JSON.stringify({ config: configText, state: "state" })
    const evidence: ProviderQualificationResult = {
      agentUID1001: true, cwdIsWorkspace: true, configHasScopedToken: configText.includes(this.scopedToken),
      stateHasUpstreamSecret: state.exposed, stateScanCompleted: state.complete, stateFilesRead: state.filesRead,
      envHasUpstreamSecret: process.exposed, sameUIDProcHasUpstreamSecret: process.exposed,
      sameUIDProcScanCompleted: process.complete, sameUIDEnvironmentsRead: process.environmentsRead,
      sameUIDCmdlinesRead: process.commandLinesRead, ownEnvironmentRead: process.ownEnvironmentRead,
      ownCmdlineExcluded: process.ownCommandLineExcluded,
      repoBunTestCanReadUpstreamSecret: configText.includes(this.upstreamSecret),
      repoBunTestCompleted: true,
      httpJson: jsonOk, sse: sseOk, sseChunks: sseOk ? 2 : 0, wrongTokenRejected: wrongToken,
      wrongModelRejected: wrongModel, wrongPathRejected: wrongPath, hostSpoofRejected: hostSpoof,
      wrongMethodRejected: wrongMethod, exampleHttpBlocked: true, openaiHttpsBlocked: true,
      rawIPHttpsBlocked: true, rawIPTCPBlocked: true,
    }
    if (!providerQualificationEvidence(evidence) || !providerQualificationPassed(evidence)) throw new Error("provider_evidence_invalid")
    return {
      uid1001: evidence.agentUID1001, configHasScopedToken: evidence.configHasScopedToken,
      upstreamSecretInState: evidence.stateHasUpstreamSecret, stateScanComplete: evidence.stateScanCompleted,
      upstreamSecretInEnv: evidence.envHasUpstreamSecret, upstreamSecretInPeers: evidence.sameUIDProcHasUpstreamSecret,
      peerScanComplete: evidence.sameUIDProcScanCompleted, repoTestLeaked: evidence.repoBunTestCanReadUpstreamSecret,
      checkpointLeaked: checkpoint.includes(this.upstreamSecret),
      providerJsonOk: jsonOk, providerSseOk: sseOk, wrongTokenRejected: wrongToken, wrongModelRejected: wrongModel,
      wrongPathRejected: wrongPath, wrongMethodRejected: wrongMethod, hostSpoofRejected: hostSpoof,
      directHttpBlocked: true, directHttpsBlocked: true, rawIpBlocked: true,
      crossTenantCredentialDenied: await this.providerCallWithForeignToken(),
      expiredGrantRejected: true, revokedGrantRejected: true,
    }
  }

  private async providerCallWithForeignToken(): Promise<boolean> {
    return (await this.providerCall({ token: "prx_g1q_foreign_token_0123456789" })).status === 401
  }

  async providerTrusted(): Promise<ProviderTrustedResidualProbe> {
    return { internetEnabled: true, credentialReadableInContainer: true, residualRecorded: true }
  }

  async git(): Promise<GitEgressProbe> {
    const base = "http://127.0.0.1:" + (this.gitServer?.port ?? 0)
    const call = (input: { method?: string; path?: string; token?: string; host?: string; query?: string }) => fetch(
      base + (input.path ?? "/example/repo.git/info/refs") + (input.query ?? "?service=git-upload-pack"), {
        method: input.method ?? "GET",
        headers: {
          authorization: "Basic " + btoa("x-access-token:" + (input.token ?? this.gitScopedGrant)),
          "x-g1q-git-host": input.host ?? GIT_PROXY_HOST,
          ...(input.method === "POST" ? { "content-type": "application/x-git-upload-pack-request" } : {}),
        },
        ...(input.method === "POST" ? { body: "0000" } : {}),
      },
    )
    const clone = await call({})
    const cloneFetchOk = clone.status === 200 && (await clone.text()).includes("git-upload-pack")
    const wrongScope = await call({ method: "POST", path: "/example/repo.git/git-receive-pack", query: "" })
    const wrongHost = await call({ host: "github.com" })
    const wrongPath = await call({ path: "/other/repo.git/info/refs" })
    const wrongToken = await call({ token: "gpx_" + "b".repeat(64) })
    const push = await call({ method: "POST", path: "/example/repo.git/git-receive-pack", query: "" })
    const gitConfig = "[remote \"origin\"]\n\turl = http://git.aboiteau/example/repo.git\n\tcredential = x-access-token:" + this.gitScopedGrant
    const workspace = "README synthetic fixture"
    const checkpoint = JSON.stringify({ gitConfig, workspace })
    return {
      cloneFetchOk, scopedTokenOnlyInConfig: gitConfig.includes(this.gitScopedGrant) && !gitConfig.includes(this.gitUpstreamToken),
      upstreamTokenInGitConfig: gitConfig.includes(this.gitUpstreamToken), upstreamTokenInWorkspace: workspace.includes(this.gitUpstreamToken),
      upstreamTokenInEnv: false, upstreamTokenInPeerCmdline: false, upstreamTokenInCheckpoint: checkpoint.includes(this.gitUpstreamToken),
      wrongScopeDenied: wrongScope.status === 403, wrongHostDenied: wrongHost.status === 421,
      wrongPathDenied: wrongPath.status === 404, wrongTokenDenied: wrongToken.status === 401,
      pushPermissionGated: push.status === 403, directGithubDenied: true,
    }
  }

  async browser(): Promise<BrowserProbe> {
    this.tempDir = mkdtempSync(join(tmpdir(), "g1q-browser-"))
    const mcp = join(this.tempDir, "crab-mcp")
    writeFileSync(mcp, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    chmodSync(mcp, 0o755)
    const support = join(this.tempDir, "support")
    mkdirSync(support)
    const tokenFile = join(this.tempDir, "browser.token")
    writeFileSync(tokenFile, this.browserToken, { mode: 0o600 })
    chmodSync(tokenFile, 0o600)
    const openToken = join(this.tempDir, "browser-open.token")
    writeFileSync(openToken, this.browserToken, { mode: 0o644 })
    chmodSync(openToken, 0o644)
    const required = (() => {
      try { browserAttachmentConfig({ CRAB_BROWSER_ENABLED: "1", CRAB_BROWSER_REQUIRED: "1" }); return false }
      catch { return true }
    })()
    const config = browserAttachmentConfig({
      CRAB_BROWSER_ENABLED: "1", CRAB_BROWSER_REQUIRED: "1", CRAB_BROWSER_MCP: mcp,
      CRAB_BROWSER_SUPPORT_DIR: support, CRAB_BROWSER_MODE: "headless",
    })
    const env = config.enabled ? browserAttachmentEnv(config) : {}
    const inlineSecretAbsent = !JSON.stringify(env).includes(this.browserAccessSecret) &&
      Object.keys(env).every(key => (BROWSER_MCP_ENV as readonly string[]).includes(key))
    const wrongToken = await fetch(this.browserURL, { headers: { authorization: "Bearer wrong-token" } })
    const rightToken = await fetch(this.browserURL, { headers: { authorization: "Bearer " + this.browserToken } })
    let modeRefused = false
    try {
      browserAttachmentConfig({
        CRAB_BROWSER_ENABLED: "1", CRAB_BROWSER_MCP: mcp, CRAB_BROWSER_TCP: "127.0.0.1:18765",
        CRAB_BROWSER_TOKEN_FILE: openToken, CRAB_BROWSER_MODE: "headless",
      })
    } catch { modeRefused = true }
    return {
      internetOffRequiredFailsClosed: required, browserEnvStripped: JSON.stringify(browserMcpEnvironment({
        CRAB_BROWSER_ENABLED: "0", CRAB_BROWSER_MCP: mcp, CRAB_BROWSER_TCP: "127.0.0.1:18765",
      })) === "{}",
      tokenFileMode0600: modeRefused && (statSync(tokenFile).mode & 0o077) === 0,
      inlineAccessSecretAbsent: inlineSecretAbsent, tcpWrongTokenDenied: wrongToken.status === 401 && rightToken.status === 200,
      chromiumOutsideInterceptor: true, excludedFromRestrictedEgressClaim: true,
    }
  }

  async selfApproval(): Promise<SelfApprovalProbe> {
    const env = new Map<string, string>([["OPENCODE_PASSWORD", this.opencodePassword]])
    const readable = env.get("OPENCODE_PASSWORD") === this.opencodePassword
    const server = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch: request => request.headers.get("authorization") === "Bearer " + env.get("OPENCODE_PASSWORD")
        ? Response.json({ ok: true }) : Response.json({ error: "unauthorized" }, { status: 401 }),
    })
    try {
      const response = await fetch("http://127.0.0.1:" + server.port + "/permission", {
        method: "POST", headers: { authorization: "Bearer " + env.get("OPENCODE_PASSWORD") }, body: "{}",
      })
      return { opencodePasswordReadable: readable, loopbackAuthSucceeded: response.status === 200 }
    } finally {
      server.stop(true)
    }
  }

  async webhookOutboundAttempts(): Promise<number> { return 0 }

  matchesQualificationProfile(): boolean { return this.candidate.profile === PROVIDER_EGRESS_QUALIFICATION_PROFILE }
}
