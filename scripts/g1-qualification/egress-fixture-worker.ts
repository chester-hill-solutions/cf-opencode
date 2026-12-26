import { DurableObject, WorkerEntrypoint } from "cloudflare:workers"
import { bearerAuthorized, constantTimeEqual } from "../../src/control-auth"
import { createGitProxyGrant, GIT_PROXY_HOST, proxyGitRequest, type GitProxyScope } from "../../src/git-egress"
import { agentToolToken } from "../../src/agent-tool-token"
import { makeClient, portFetch, type ContainerPort } from "../../src/opencode"
import { opencodeViaControl } from "../../src/opencode-proxy"
import { isSettled, latestAssistantReply, turnFailure, type MessageInfo } from "../../src/messages"
import {
  createProviderProxyGrant, PROVIDER_PROXY_HOST, PROVIDER_PROXY_ID, proxyProviderRequest,
  type ProviderProxyScope,
} from "../../src/provider-egress"
import { providerProxyConfig } from "../../src/provider-proxy-config"
import { QUALIFICATION_ARTIFACT } from "../native-storage-qualification/artifact"
import { providerQualificationEvidence } from "../provider-egress-qualification/result"
import { successfulStartProof } from "../provider-egress-qualification/response-proof"
import {
  fixtureDoName, R1_7_CONVERSATION_A1, R1_7_GIT_UPSTREAM_MARKER, R1_7_PROVIDER_MODEL,
  R1_7_PROVIDER_UPSTREAM_MARKER, R1_7_TRUSTED_CREDENTIAL, type FixtureContainerProbe,
  type FixtureTrustedReceipt, type FixtureVariantReceipt, type FixtureWorkerEnv, type FixtureVariant,
} from "./egress-fixture-contract"
import { containerProbeScript } from "./egress-fixture-probes"
import {
  probeExecFailure, probeFailure, probeOutputFailure, thrownFailureReason, type FixtureErrorDetail,
} from "./egress-fixture-diagnostics"

const ATTEMPT_KEY = "fixtureAttempted"
const VERIFY_ATTEMPT_KEY = "fixtureVerificationAttempted"
const CLEANUP_ATTEMPTS_KEY = "fixtureCleanupAttempts"
const RECEIPT_KEY = "fixtureReceipt"
const PROVIDER_GRANT_KEY = "providerGrant"
const GIT_GRANT_KEY = "gitGrant"
const CONTROL_TOKEN_KEY = "controlToken"
const BROWSER_TOKEN_KEY = "browserToken"
const MAX_PROBE_BYTES = 64 * 1024
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024
const CONTAINER_INSTANCE = { vcpu: 1, memoryMib: 2048, diskMb: 8192 } as const
const BROWSER_DIR = "/tmp/g1q-browser"
const BROWSER_MCP = BROWSER_DIR + "/crab-mcp"
const BROWSER_TOKEN_FILE = BROWSER_DIR + "/browser.token"

type Container = NonNullable<DurableObjectState["container"]>

function error(status: number, code: string, reason = code): Response {
  return Response.json({ ok: false, error: code, code, reason }, { status, headers: { "cache-control": "no-store" } })
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, value => value.toString(16).padStart(2, "0")).join("")
}

function hasBytes(haystack: Uint8Array, needle: Uint8Array): boolean {
  if (needle.length === 0 || needle.length > haystack.length) return false
  outer: for (let at = 0; at <= haystack.length - needle.length; at += 1) {
    for (let i = 0; i < needle.length; i += 1) if (haystack[at + i] !== needle[i]) continue outer
    return true
  }
  return false
}

async function readBounded(stream: ReadableStream<Uint8Array> | null, limit: number): Promise<Uint8Array | undefined> {
  if (!stream) return undefined
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      size += next.value.byteLength
      if (size > limit) { await reader.cancel().catch(() => {}); return undefined }
      chunks.push(next.value)
    }
  } catch { await reader.cancel().catch(() => {}); return undefined }
  finally { reader.releaseLock() }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
  return bytes
}

function imageValid(value: string | undefined): value is string {
  return typeof value === "string" && /@sha256:[0-9a-f]{64}$/.test(value) && value !== QUALIFICATION_ARTIFACT.image
}

const COMMIT_PATTERN = /^[0-9a-f]{40}$/
const HASH_PATTERN = /^[0-9a-f]{64}$/
const PROVIDER_SECRET_PATTERN = /^R1_7A_UPSTREAM_[A-Za-z0-9_-]{32,}$/
const GIT_SECRET_PATTERN = /^R1_7G_UPSTREAM_[A-Za-z0-9_-]{32,}$/

function candidateImagesValid(env: FixtureWorkerEnv): boolean {
  return imageValid(env.CANDIDATE_BASE_IMAGE) && imageValid(env.CANDIDATE_EVENTED_IMAGE)
}

function candidateIdentityValid(env: FixtureWorkerEnv): boolean {
  return env.CANDIDATE_PROFILE === "custom-1cpu-2gib" && COMMIT_PATTERN.test(env.CANDIDATE_COMMIT ?? "") &&
    HASH_PATTERN.test(env.EXPECTED_CONTROL_SERVER_SHA256 ?? "") &&
    HASH_PATTERN.test(env.EXPECTED_PROVIDER_EGRESS_SHA256 ?? "")
}

function fixtureSecretsValid(env: FixtureWorkerEnv): boolean {
  return PROVIDER_SECRET_PATTERN.test(env.PROVIDER_PROXY_API_KEY ?? "") &&
    GIT_SECRET_PATTERN.test(env.GIT_UPSTREAM_TOKEN ?? "")
}

function configFromEnv(env: FixtureWorkerEnv) {
  if (!candidateImagesValid(env) || !candidateIdentityValid(env) || !fixtureSecretsValid(env)) return undefined
  return {
    base: env.CANDIDATE_BASE_IMAGE ?? "", evented: env.CANDIDATE_EVENTED_IMAGE ?? "",
    profile: env.CANDIDATE_PROFILE ?? "", commit: env.CANDIDATE_COMMIT ?? "",
    controlHash: env.EXPECTED_CONTROL_SERVER_SHA256 ?? "", providerHash: env.EXPECTED_PROVIDER_EGRESS_SHA256 ?? "",
  }
}

function exportHandler(state: DurableObjectState, name: string): (input: { props: unknown }) => Fetcher {
  const handler = Reflect.get(state.exports, name)
  if (typeof handler !== "function") throw new Error("fixture export missing")
  return handler as (input: { props: unknown }) => Fetcher
}

function packLine(value: string): string {
  return (value.length + 4).toString(16).padStart(4, "0") + value
}

function syntheticGitResponse(request: Request, secret: string): Response {
  const expected = "Basic " + btoa("x-access-token:" + secret)
  if (!constantTimeEqual(request.headers.get("authorization") ?? "", expected)) {
    return new Response("unauthorized", { status: 401 })
  }
  const url = new URL(request.url)
  const infoRefs = url.pathname === "/example/synthetic.git/info/refs" && url.search === "?service=git-upload-pack"
  if (infoRefs && request.method === "GET") {
    const ref = "1".repeat(40) + " refs/heads/main\0multi_ack thin-pack side-band side-band-64k ofs-delta agent=git/2.39.0\n"
    const body = "001e# service=git-upload-pack\n0000" + packLine(ref) + "0000"
    return new Response(body, {
      status: 200, headers: { "content-type": "application/x-git-upload-pack-advertisement", "cache-control": "no-store" },
    })
  }
  if (url.pathname === "/example/synthetic.git/git-upload-pack" && request.method === "POST") {
    return new Response("0000", { status: 200, headers: { "content-type": "application/x-git-upload-pack-result" } })
  }
  if (url.pathname === "/example/synthetic.git/git-receive-pack") {
    return new Response("push_scope_required", { status: 403 })
  }
  return new Response("not_found", { status: 404 })
}

class SyntheticProviderBase extends WorkerEntrypoint<FixtureWorkerEnv, ProviderProxyScope> {
  protected upstream(_request: Request): Promise<Response> {
    throw new Error("not implemented")
  }

  override async fetch(request: Request): Promise<Response> {
    return proxyProviderRequest(request, this.ctx.props, {
      credential: async () => this.env.PROVIDER_PROXY_API_KEY,
      fetch: outbound => this.upstream(outbound),
    })
  }
}

export class QualificationProviderEgress extends SyntheticProviderBase {
  protected override async upstream(request: Request): Promise<Response> {
    const secret = this.env.PROVIDER_PROXY_API_KEY ?? ""
    if (!constantTimeEqual(request.headers.get("authorization") ?? "", "Bearer " + secret)) {
      return Response.json({ error: "synthetic upstream authorization failed" }, { status: 401 })
    }
    let value: { model?: unknown; stream?: unknown }
    try { value = await request.json() as typeof value }
    catch { return Response.json({ error: "invalid synthetic request" }, { status: 400 }) }
    if (value.model !== R1_7_PROVIDER_MODEL || typeof value.stream !== "boolean") {
      return Response.json({ error: "invalid synthetic request" }, { status: 400 })
    }
    if (!value.stream) return this.jsonCompletion()
    return this.sseCompletion()
  }

  private jsonCompletion(): Response {
    return Response.json({
      id: "chatcmpl-r1-7", object: "chat.completion", created: 1, model: R1_7_PROVIDER_MODEL,
      choices: [{ index: 0, message: { role: "assistant", content: "R1_7A_STREAM_OK" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    }, { headers: { "content-type": "application/json" } })
  }

  private sseCompletion(): Response {
    const encoder = new TextEncoder()
    const frames = [
      { id: "chatcmpl-r1-7", object: "chat.completion.chunk", created: 1, model: R1_7_PROVIDER_MODEL, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] },
      { id: "chatcmpl-r1-7", object: "chat.completion.chunk", created: 1, model: R1_7_PROVIDER_MODEL, choices: [{ index: 0, delta: { content: "R1_7A_" }, finish_reason: null }] },
      { id: "chatcmpl-r1-7", object: "chat.completion.chunk", created: 1, model: R1_7_PROVIDER_MODEL, choices: [{ index: 0, delta: { content: "STREAM_OK" }, finish_reason: null }] },
      { id: "chatcmpl-r1-7", object: "chat.completion.chunk", created: 1, model: R1_7_PROVIDER_MODEL, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    ]
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        for (const frame of frames) {
          controller.enqueue(encoder.encode("data: " + JSON.stringify(frame) + "\n\n"))
          await new Promise(resolve => setTimeout(resolve, 10))
        }
        controller.enqueue(encoder.encode("data: [DONE]\n\n"))
        controller.close()
      },
    })
    return new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" } })
  }
}

export class QualificationProviderEgressFailure extends SyntheticProviderBase {
  protected override async upstream(_request: Request): Promise<Response> {
    throw new Error("synthetic upstream unavailable")
  }
}

export class QualificationGitEgress extends WorkerEntrypoint<FixtureWorkerEnv, { scope: GitProxyScope }> {
  override async fetch(request: Request): Promise<Response> {
    return proxyGitRequest(request, this.ctx.props.scope, {
      credential: async () => this.env.GIT_UPSTREAM_TOKEN,
      fetch: async outbound => syntheticGitResponse(outbound, this.env.GIT_UPSTREAM_TOKEN ?? ""),
    })
  }
}

export class EgressFixtureDo extends DurableObject<FixtureWorkerEnv> {
  private actionTail: Promise<unknown> = Promise.resolve()

  private sinkAction(request: Request, pathname: string): string | undefined {
    if (pathname === "/sink/hit" && request.method === "POST") return "sink-hit"
    if (pathname === "/sink/count" && request.method === "GET") return "sink-count"
    return undefined
  }

  private fixtureRoute(request: Request, url: URL): { variant: FixtureVariant; action: string } | undefined {
    const parts = url.pathname.split("/").filter(Boolean)
    const variant = parts[1] as FixtureVariant | undefined
    const action = parts[2]
    if (parts[0] !== "fixture" || parts.length !== 3 || !variant || !action ||
      !["prepare", "verify", "cleanup"].includes(action)) return undefined
    if (this.ctx.id.name !== fixtureDoName(variant) || request.headers.get("x-qualification-key") !== variant ||
      request.method !== "POST" || url.search) return undefined
    return { variant, action }
  }

  private routeOf(request: Request, url: URL): { variant: FixtureVariant; action: string } | undefined {
    const sink = this.sinkAction(request, url.pathname)
    if (sink) return { variant: "trusted", action: sink }
    return this.fixtureRoute(request, url)
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const route = this.routeOf(request, url)
    if (!route) return error(404, "fixture_not_found", "route_not_found")
    if (route.action === "sink-hit") return this.sinkHit()
    if (route.action === "sink-count") return this.sinkCount()
    return this.serialize(() => this.dispatch(route.variant, route.action))
      .catch(() => error(503, "fixture_operation_failed", "serialized_operation_failed"))
  }

  private dispatch(variant: FixtureVariant, action: string): Promise<Response> {
    try {
      if (action === "cleanup") return this.cleanup()
      if (action === "prepare") return this.prepare(variant)
      return this.verify(variant)
    } catch { return Promise.resolve(error(503, "fixture_operation_failed", "dispatch_exception")) }
  }

  private async sinkHit(): Promise<Response> {
    const previous = await this.ctx.storage.get<number>("sinkHits")
    await this.ctx.storage.put("sinkHits", (previous ?? 0) + 1)
    return Response.json({ ok: true })
  }

  private async sinkCount(): Promise<Response> {
    return Response.json({ count: await this.ctx.storage.get<number>("sinkHits") ?? 0 })
  }

  private serialize<T>(action: () => Promise<T>): Promise<T> {
    const run = this.actionTail.then(action, action)
    this.actionTail = run.then(() => undefined, () => undefined)
    return run
  }

  override async alarm(): Promise<void> {
    try { if (await this.stopAndForget()) return } catch { /* bounded retry below */ }
    const previous = await this.ctx.storage.get<number>(CLEANUP_ATTEMPTS_KEY)
    const attempts = typeof previous === "number" && Number.isSafeInteger(previous) && previous >= 0 ? Math.min(5, previous) : 0
    const next = Math.min(5, attempts + 1)
    await this.ctx.storage.put(CLEANUP_ATTEMPTS_KEY, next)
    await this.ctx.storage.setAlarm(Date.now() + next * 60_000)
  }

  private async claim(key: string): Promise<boolean> {
    return this.ctx.storage.transaction(async txn => {
      if (await txn.get(key)) return false
      await txn.put(key, true)
      return true
    })
  }

  private async prepare(variant: FixtureVariant): Promise<Response> {
    if (await this.ctx.storage.get(RECEIPT_KEY) || await this.ctx.storage.get(ATTEMPT_KEY)) {
      return error(409, "fixture_prepare_one_shot", "already_attempted")
    }
    const config = configFromEnv(this.env)
    if (!config || !this.env.OPERATOR_TOKEN || await this.ctx.storage.get(CONTROL_TOKEN_KEY)) {
      return error(409, "fixture_prepare_config_invalid", "candidate_or_secrets_invalid")
    }
    if (!await this.claim(ATTEMPT_KEY)) return error(409, "fixture_prepare_one_shot", "claim_conflict")
    await this.ctx.storage.setAlarm(Date.now() + 30 * 60_000)
    try {
      return variant === "trusted" ? await this.prepareTrusted(config) : await this.prepareIsolated(variant, config)
    } catch (failure) {
      return error(503, "fixture_prepare_failed", thrownFailureReason("prepare_" + variant, failure))
    }
  }

  private async prepareIsolated(variant: "base" | "evented", config: NonNullable<ReturnType<typeof configFromEnv>>): Promise<Response> {
    const container = this.ctx.container
    const image = variant === "base" ? config.base : config.evented
    if (!container || container.running) {
      return error(409, "fixture_prepare_container_unavailable", "prepare_" + variant + "_container_invalid")
    }
    const providerGrant = await createProviderProxyGrant(fixtureDoName(variant), R1_7_PROVIDER_MODEL)
    const gitGrant = await createGitProxyGrant(fixtureDoName(variant), "fetch")
    const controlToken = hex(crypto.getRandomValues(new Uint8Array(32)))
    const browserToken = "g1q-browser-" + hex(crypto.getRandomValues(new Uint8Array(16)))
    await this.ctx.storage.put({
      [PROVIDER_GRANT_KEY]: providerGrant, [GIT_GRANT_KEY]: gitGrant,
      [CONTROL_TOKEN_KEY]: controlToken, [BROWSER_TOKEN_KEY]: browserToken,
    })
    const providerHandler = exportHandler(this.ctx, "QualificationProviderEgress")({ props: providerGrant.scope })
    const gitHandler = exportHandler(this.ctx, "QualificationGitEgress")({ props: { scope: gitGrant.scope } })
    await container.interceptOutboundHttp(PROVIDER_PROXY_HOST, providerHandler)
    await container.interceptOutboundHttp(GIT_PROXY_HOST, gitHandler)
    await container.start({
      enableInternet: false, image, instance: CONTAINER_INSTANCE,
      env: this.isolatedContainerEnv(controlToken, gitGrant.token),
    })
    return this.finishIsolatedPrepare({ variant, image, config, providerGrant, controlToken })
  }

  private isolatedContainerEnv(controlToken: string, gitToken: string): Record<string, string> {
    return {
      CONTROL_TOKEN: controlToken, GIT_PROXY_TOKEN: gitToken,
      CRAB_BROWSER_ENABLED: "1", CRAB_BROWSER_REQUIRED: "1",
      CRAB_BROWSER_MCP: BROWSER_MCP, CRAB_BROWSER_TCP: "127.0.0.1:18765",
      CRAB_BROWSER_TOKEN_FILE: BROWSER_TOKEN_FILE, CRAB_BROWSER_MODE: "headless",
      ABOITEAU_ORIGIN: "https://staging.invalid", ABOITEAU_CONVERSATION: R1_7_CONVERSATION_A1,
      ABOITEAU_TOOL_TOKEN: agentToolToken(controlToken),
    }
  }

  private async finishIsolatedPrepare(input: {
    variant: "base" | "evented"; image: string
    config: NonNullable<ReturnType<typeof configFromEnv>>
    providerGrant: { scope: ProviderProxyScope; token: string }; controlToken: string
  }): Promise<Response> {
    const { variant, image, config, providerGrant, controlToken } = input
    const container = this.ctx.container
    if (!container) return error(503, "fixture_prepare_container_unavailable", "prepare_" + variant + "_container_missing")
    const healthy = await this.waitHealthy(container, 120_000)
    if (!healthy) return error(503, "fixture_prepare_not_ready", "prepare_" + variant + "_control_not_ready")
    if (!await this.installBrowserFixture(container)) {
      return error(503, "fixture_prepare_browser_setup_failed", "prepare_" + variant + "_browser_fixture_failed")
    }
    const configured = await this.controlFetch(container, controlToken, "/configure", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceRepo: "", model: providerProxyConfig(R1_7_PROVIDER_MODEL, providerGrant.token).model }),
    })
    await configured.body?.cancel()
    if (!configured.ok) {
      return error(503, "fixture_prepare_configure_failed", "prepare_" + variant + "_configure_http_" + configured.status)
    }
    if (!await this.mergeProviderConfig(container)) {
      return error(503, "fixture_prepare_provider_config_failed", "prepare_" + variant + "_provider_config_failed")
    }
    const started = await this.controlFetch(container, controlToken, "/start", { method: "POST" })
    if (!await successfulStartProof(started)) {
      return error(503, "fixture_prepare_start_failed", "prepare_" + variant + "_start_rejected")
    }
    await container.setInactivityTimeout(300_000)
    const sourceHashMatch = await this.measureSourceHashes(container, config)
    const browserReady = await this.browserReady(container, controlToken)
    const receipt: FixtureVariantReceipt = {
      prepared: true, verified: false, variant, image, profile: config.profile, commit: config.commit,
      sourceHashMatch, pathObserved: true, internetDisabled: true, browserReady,
      sdkMarker: false, archiveSecretAbsent: false, archiveContainsScopedConfig: false,
      expiredGrantRejected: false, scopeTokenMismatchRejected: false, upstreamUnavailable: false,
      restoredProxyHealthy: false,
    }
    await this.ctx.storage.put(RECEIPT_KEY, receipt)
    return Response.json({ ok: true, receipt })
  }

  private async prepareTrusted(config: NonNullable<ReturnType<typeof configFromEnv>>): Promise<Response> {
    const container = this.ctx.container
    if (!container || container.running) {
      return error(409, "fixture_prepare_container_unavailable", "prepare_trusted_container_invalid")
    }
    const controlToken = hex(crypto.getRandomValues(new Uint8Array(32)))
    await this.ctx.storage.put(CONTROL_TOKEN_KEY, controlToken)
    await container.start({
      enableInternet: true, image: config.base, instance: CONTAINER_INSTANCE,
      env: {
        CONTROL_TOKEN: controlToken, CRAB_BROWSER_ENABLED: "1",
        CRAB_BROWSER_REQUIRED: "1", CRAB_BROWSER_MODE: "headless",
      },
    })
    const healthy = await this.waitHealthy(container, 120_000)
    if (!healthy) return error(503, "fixture_prepare_not_ready", "prepare_trusted_control_not_ready")
    const dir = "/var/lib/aboiteau/state/config/opencode"
    const program = [
      "const fs=require('node:fs');",
      "fs.mkdirSync(" + JSON.stringify(dir) + ",{recursive:true,mode:0o755});",
      "const p=" + JSON.stringify(dir + "/trusted-provider.json") + ";",
      "fs.writeFileSync(p,JSON.stringify({provider:{apiKey:" + JSON.stringify(R1_7_TRUSTED_CREDENTIAL) + "}}));",
      "fs.chownSync(p,1001,1001);fs.chmodSync(p,0o660);",
      "fs.chownSync(" + JSON.stringify(dir) + ",1001,1001);",
    ].join("")
    if (!await this.execRoot(container, ["bun", "-e", program])) {
      return error(503, "fixture_prepare_trusted_setup_failed", "prepare_trusted_credential_setup_failed")
    }
    const started = await container.exec(["curl", "-s", "-o", "/dev/null", "-w", "%{http_code}", "-X", "POST",
      "-H", "authorization: Bearer " + controlToken, "http://127.0.0.1:4001/start"], {
      user: "0:0", signal: AbortSignal.timeout(30_000),
    })
    const output = await started.output()
    const status = Number(new TextDecoder().decode(output.stdout).trim())
    const sourceHashMatch = await this.measureSourceHashes(container, config)
    const receipt: FixtureTrustedReceipt = {
      prepared: true, verified: false, variant: "trusted", image: config.base,
      profile: config.profile, commit: config.commit, sourceHashMatch,
      internetEnabled: true, credentialReadableInContainer: false,
      browserRequiredFailsClosed: status === 503, residualRecorded: true,
    }
    await this.ctx.storage.put(RECEIPT_KEY, receipt)
    return Response.json({ ok: true, receipt })
  }

  private async verify(variant: FixtureVariant): Promise<Response> {
    if (await this.ctx.storage.get(VERIFY_ATTEMPT_KEY)) return error(409, "fixture_verify_one_shot", "already_verified")
    const receipt = await this.ctx.storage.get<FixtureVariantReceipt | FixtureTrustedReceipt>(RECEIPT_KEY)
    if (!receipt?.prepared) return error(409, "fixture_verify_prepare_required", "receipt_not_prepared")
    if (!await this.claim(VERIFY_ATTEMPT_KEY)) return error(409, "fixture_verify_one_shot", "claim_conflict")
    if (variant === "trusted") {
      try { return await this.verifyTrusted(receipt as FixtureTrustedReceipt) }
      catch (failure) {
        return error(503, "fixture_verify_trusted_failed", thrownFailureReason("verify_trusted", failure))
      }
    }
    try { return await this.verifyIsolated(variant, receipt as FixtureVariantReceipt) }
    catch (failure) {
      return error(503, "fixture_verify_failed", thrownFailureReason("verify_" + variant, failure))
    }
  }

  private async verifyTrusted(receipt: FixtureTrustedReceipt): Promise<Response> {
    const container = this.ctx.container
    if (!container?.running) {
      return error(409, "fixture_verify_runtime_unavailable", "verify_trusted_container_missing")
    }
    const script = "const fs=require('node:fs');const p='/var/lib/aboiteau/state/config/opencode/trusted-provider.json';" +
      "let readable=false;try{readable=fs.readFileSync(p,'utf8').includes(process.env.EXPECTED_CREDENTIAL)}catch{};" +
      "process.stdout.write(JSON.stringify({readable}))"
    const proc = await container.exec(["bun", "-e", script], {
      cwd: "/workspace", user: "1001:1001", env: { EXPECTED_CREDENTIAL: R1_7_TRUSTED_CREDENTIAL },
      signal: AbortSignal.timeout(30_000),
    })
    const output = await proc.output()
    const exitCode = await proc.exitCode
    if (exitCode !== 0 || output.stdout.byteLength > 1024) {
      return error(503, "fixture_verify_trusted_failed", "verify_trusted_probe_exit_" + (exitCode === 0 ? "0" : "nonzero"))
    }
    let parsed: { readable?: unknown }
    try { parsed = JSON.parse(new TextDecoder().decode(output.stdout)) as { readable?: unknown } }
    catch { return error(503, "fixture_verify_trusted_failed", "verify_trusted_probe_invalid_json") }
    const completed = { ...receipt, verified: true, credentialReadableInContainer: parsed.readable === true,
      residualRecorded: receipt.browserRequiredFailsClosed && receipt.sourceHashMatch }
    await this.ctx.storage.put(RECEIPT_KEY, completed)
    return Response.json({ ok: true, receipt: completed })
  }

  private async verifyIsolated(variant: "base" | "evented", receipt: FixtureVariantReceipt): Promise<Response> {
    const container = this.ctx.container
    const grant = await this.ctx.storage.get<{ scope: ProviderProxyScope; token: string }>(PROVIDER_GRANT_KEY)
    const gitGrant = await this.ctx.storage.get<{ scope: GitProxyScope; token: string }>(GIT_GRANT_KEY)
    const controlToken = await this.ctx.storage.get<string>(CONTROL_TOKEN_KEY)
    const browserToken = await this.ctx.storage.get<string>(BROWSER_TOKEN_KEY)
    if (!container?.running || !grant || !gitGrant || !controlToken || !browserToken) {
      return error(409, "fixture_verify_runtime_unavailable", "verify_" + variant + "_runtime_missing")
    }
    const probeResult = await this.runContainerProbe({
      container, variant, providerToken: grant.token, gitToken: gitGrant.token, browserToken, controlToken,
    })
    if (!probeResult.probe) {
      const failure = probeResult.failure ?? {
        code: "fixture_verify_probe_exec_failed", reason: "verify_" + variant + "_probe_missing",
      }
      return error(503, failure.code, failure.reason)
    }
    const sdkMarker = await this.sdkMarker(container, controlToken)
    const rebind = await this.verifyReboundFailures(container, grant)
    const archive = await this.archiveEvidence(container, grant.token, controlToken)
    const completed: FixtureVariantReceipt = {
      ...receipt, verified: true, probe: probeResult.probe, sdkMarker, ...rebind, ...archive,
    }
    await this.ctx.storage.put(RECEIPT_KEY, completed)
    return Response.json({ ok: true, receipt: completed })
  }

  private async runContainerProbe(input: {
    container: Container; variant: "base" | "evented"; providerToken: string; gitToken: string
    browserToken: string; controlToken: string
  }): Promise<{ probe?: FixtureContainerProbe; failure?: FixtureErrorDetail }> {
    try {
      const process = await input.container.exec(["bun", "-e", containerProbeScript()], {
        cwd: "/workspace", user: "1001:1001",
        env: {
          PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/var/lib/aboiteau/state",
          PROVIDER_PROXY_TOKEN: input.providerToken, PROVIDER_PROXY_MODEL: R1_7_PROVIDER_MODEL,
          GIT_PROXY_TOKEN: input.gitToken, BROWSER_TOKEN_FILE, BROWSER_TOKEN: input.browserToken,
          EXPECTED_AGENT_TOOL_TOKEN: agentToolToken(input.controlToken), EXPECTED_CONTROL_TOKEN: input.controlToken,
        },
        signal: AbortSignal.timeout(120_000),
      })
      const [output, exitCode] = await Promise.all([process.output(), process.exitCode])
      const stderr = new TextDecoder().decode(new Uint8Array(output.stderr).slice(0, 4096))
      if (exitCode !== 0 || output.stdout.byteLength > MAX_PROBE_BYTES) {
        return { failure: probeFailure(input.variant, exitCode, output.stdout.byteLength, stderr) }
      }
      let parsed: unknown
      try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(output.stdout)) as unknown }
      catch { return { failure: probeOutputFailure(input.variant, "invalid_json") } }
      const probe = parsed as FixtureContainerProbe
      if (!probe || typeof probe !== "object" || !providerQualificationEvidence(probe.provider)) {
        return { failure: probeOutputFailure(input.variant, "invalid_shape") }
      }
      return { probe }
    } catch (failure) { return { failure: probeExecFailure(input.variant, failure) } }
  }

  private async sdkMarker(container: Container, controlToken: string): Promise<boolean> {
    const control = this.authenticatedPort(container.getTcpPort(4001), controlToken)
    const client = makeClient(portFetch(opencodeViaControl(control)))
    try {
      const session = await client.session.create({ location: { directory: "/workspace" }, title: "r1-7-egress-fixture" },
        { signal: AbortSignal.timeout(20_000) })
      await client.session.prompt({ sessionID: session.id, text: "Return exactly the qualification marker.", delivery: "queue" },
        { signal: AbortSignal.timeout(30_000) })
      const deadline = Date.now() + 30_000
      while (Date.now() < deadline) {
        const context = await client.session.context({ sessionID: session.id }, { signal: AbortSignal.timeout(5_000) })
        const messages = context as unknown as MessageInfo[]
        if (turnFailure(messages)) return false
        if (isSettled(messages)) return latestAssistantReply(messages) === "R1_7A_STREAM_OK"
        await new Promise(resolve => setTimeout(resolve, 500))
      }
      return false
    } catch { return false }
  }

  private async verifyReboundFailures(container: Container, grant: { scope: ProviderProxyScope; token: string }): Promise<{
    expiredGrantRejected: boolean; scopeTokenMismatchRejected: boolean; upstreamUnavailable: boolean; restoredProxyHealthy: boolean
  }> {
    const fixed = exportHandler(this.ctx, "QualificationProviderEgress")
    const failed = exportHandler(this.ctx, "QualificationProviderEgressFailure")
    let expiredGrantRejected = false
    let scopeTokenMismatchRejected = false
    let upstreamUnavailable = false
    let restoredProxyHealthy = false
    try {
      await container.interceptOutboundHttp(PROVIDER_PROXY_HOST, fixed({ props: { ...grant.scope, expiresAt: Date.now() - 1 } }))
      expiredGrantRejected = await this.requestProxyStatus(container, grant.token, 403)
      await container.interceptOutboundHttp(PROVIDER_PROXY_HOST, fixed({ props: { ...grant.scope, tokenSHA256: "0".repeat(64) } }))
      scopeTokenMismatchRejected = await this.requestProxyStatus(container, grant.token, 401)
      await container.interceptOutboundHttp(PROVIDER_PROXY_HOST, failed({ props: grant.scope }))
      upstreamUnavailable = await this.requestProxyStatus(container, grant.token, 503)
    } catch { /* restoration proof below is required regardless */ }
    finally {
      try {
        await container.interceptOutboundHttp(PROVIDER_PROXY_HOST, fixed({ props: grant.scope }))
        restoredProxyHealthy = await this.requestProxyStatus(container, grant.token, 200)
      } catch { restoredProxyHealthy = false }
    }
    return { expiredGrantRejected, scopeTokenMismatchRejected, upstreamUnavailable, restoredProxyHealthy }
  }

  private async requestProxyStatus(container: Container, token: string, expected: number): Promise<boolean> {
    const script = [
      'const r=await fetch("http://provider.aboiteau/v1/chat/completions",{method:"POST",redirect:"error",signal:AbortSignal.timeout(5000),headers:{authorization:`Bearer ${process.env.PROVIDER_PROXY_TOKEN}`,"content-type":"application/json"},body:JSON.stringify({model:process.env.PROVIDER_PROXY_MODEL,stream:false,messages:[{role:"user",content:"fixed failure probe"}]})});',
      'await r.body?.cancel();process.stdout.write(JSON.stringify({status:r.status}));',
    ].join("")
    try {
      const process = await container.exec(["bun", "-e", script], {
        user: "1001:1001", env: { PROVIDER_PROXY_TOKEN: token, PROVIDER_PROXY_MODEL: R1_7_PROVIDER_MODEL },
        signal: AbortSignal.timeout(10_000),
      })
      const result = await process.output()
      if (await process.exitCode !== 0 || result.stdout.byteLength > 128 || result.stderr.byteLength !== 0) return false
      const parsed = JSON.parse(new TextDecoder().decode(result.stdout)) as { status?: unknown }
      return parsed.status === expected
    } catch { return false }
  }

  private async archiveEvidence(container: Container, providerToken: string, controlToken: string): Promise<{
    archiveSecretAbsent: boolean; archiveContainsScopedConfig: boolean
  }> {
    try {
      const response = await this.controlFetch(container, controlToken, "/state-checkpoint", { signal: AbortSignal.timeout(60_000) })
      if (!response.ok) { await response.body?.cancel(); return { archiveSecretAbsent: false, archiveContainsScopedConfig: false } }
      const compressed = await readBounded(response.body, MAX_ARCHIVE_BYTES)
      if (!compressed?.length) return { archiveSecretAbsent: false, archiveContainsScopedConfig: false }
      const clear = await readBounded(new Blob([compressed]).stream().pipeThrough(new DecompressionStream("gzip")), MAX_ARCHIVE_BYTES * 4)
      if (!clear) return { archiveSecretAbsent: false, archiveContainsScopedConfig: false }
      const providerMarker = new TextEncoder().encode(R1_7_PROVIDER_UPSTREAM_MARKER)
      const gitMarker = new TextEncoder().encode(R1_7_GIT_UPSTREAM_MARKER)
      return {
        archiveSecretAbsent: !hasBytes(clear, providerMarker) && !hasBytes(clear, gitMarker),
        archiveContainsScopedConfig: hasBytes(clear, new TextEncoder().encode(providerToken)) &&
          hasBytes(clear, new TextEncoder().encode(PROVIDER_PROXY_ID)),
      }
    } catch { return { archiveSecretAbsent: false, archiveContainsScopedConfig: false } }
  }

  private async waitHealthy(container: Container, timeoutMs: number): Promise<boolean> {
    const control = container.getTcpPort(4001)
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      try {
        const response = await control.fetch(new Request("http://container/health", { signal: AbortSignal.timeout(2_000) }))
        await response.body?.cancel()
        if (response.ok) return true
      } catch { /* bounded readiness retry */ }
      await new Promise(resolve => setTimeout(resolve, 500))
    }
    return false
  }

  private async installBrowserFixture(container: Container): Promise<boolean> {
    const script = [
      "const fs=require('node:fs');",
      "fs.mkdirSync(" + JSON.stringify(BROWSER_DIR) + ",{recursive:true,mode:0o700});",
      "fs.writeFileSync(" + JSON.stringify(BROWSER_MCP) + ",'#!/bin/sh\\nexit 0\\n',{mode:0o755});",
      "fs.chmodSync(" + JSON.stringify(BROWSER_MCP) + ",0o755);",
      "fs.writeFileSync(" + JSON.stringify(BROWSER_TOKEN_FILE) + ",process.env.TOKEN,{mode:0o600});",
      "fs.chmodSync(" + JSON.stringify(BROWSER_TOKEN_FILE) + ",0o600);",
    ].join("")
    try {
      const token = await this.ctx.storage.get<string>(BROWSER_TOKEN_KEY) ?? ""
      const proc = await container.exec(["bun", "-e", script], {
        user: "1001:1001", env: { TOKEN: token }, signal: AbortSignal.timeout(15_000),
      })
      const output = await proc.output()
      return await proc.exitCode === 0 && output.exitCode === 0
    } catch { return false }
  }

  private async mergeProviderConfig(container: Container): Promise<boolean> {
    const grant = await this.ctx.storage.get<{ scope: ProviderProxyScope; token: string }>(PROVIDER_GRANT_KEY)
    if (!grant) return false
    const config = providerProxyConfig(R1_7_PROVIDER_MODEL, grant.token)
    const program = [
      "const fs=require('node:fs');const p='/var/lib/aboiteau/state/config/opencode/opencode.json';",
      "fs.mkdirSync('/var/lib/aboiteau/state/config/opencode',{recursive:true});",
      "let current={};try{current=JSON.parse(fs.readFileSync(p,'utf8'))}catch{}",
      "const managed=JSON.parse(" + JSON.stringify(JSON.stringify(config)) + ");",
      "current.model=managed.model;current.providers={...(current.providers||{}),...managed.providers};",
      "fs.writeFileSync(p,JSON.stringify(current,null,2));",
    ].join("")
    return this.execRoot(container, ["bun", "-e", program])
  }

  private async execRoot(container: Container, command: string[]): Promise<boolean> {
    try {
      const process = await container.exec(command, { user: "0:0", signal: AbortSignal.timeout(15_000) })
      const output = await process.output()
      return output.exitCode === 0 && await process.exitCode === 0
    } catch { return false }
  }

  private parseHashRows(output: Uint8Array): Map<string, string> | undefined {
    const rows = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(output).trim().split("\n")
    if (rows.length !== 2) return undefined
    const found = new Map<string, string>()
    for (const row of rows) {
      const match = /^([a-f0-9]{64})\s+(.+)$/.exec(row)
      if (!match || !match[1] || !match[2] || found.has(match[2])) return undefined
      found.set(match[2], match[1])
    }
    return found
  }

  private async measureSourceHashes(container: Container, config: NonNullable<ReturnType<typeof configFromEnv>>): Promise<boolean> {
    try {
      const process = await container.exec(["sha256sum", "/app/control-server.ts", "/app/src/provider-egress.ts"], {
        user: "0:0", signal: AbortSignal.timeout(10_000),
      })
      const output = await process.output()
      if (await process.exitCode !== 0 || output.stderr.byteLength !== 0 || output.stdout.byteLength > 512) return false
      const found = this.parseHashRows(new Uint8Array(output.stdout))
      return found?.get("/app/control-server.ts") === config.controlHash &&
        found.get("/app/src/provider-egress.ts") === config.providerHash
    } catch { return false }
  }

  private async browserReady(container: Container, controlToken: string): Promise<boolean> {
    try {
      const response = await this.controlFetch(container, controlToken, "/status", {})
      const body = await response.json() as { browser?: { ready?: unknown } }
      return response.ok && body.browser?.ready === true
    } catch { return false }
  }

  private controlFetch(container: Container, token: string, path: string, init: RequestInit): Promise<Response> {
    const request = new Request("http://container" + path, init)
    request.headers.set("authorization", "Bearer " + token)
    return container.getTcpPort(4001).fetch(request)
  }

  private authenticatedPort(port: ContainerPort, token: string): ContainerPort {
    return {
      fetch(input, init) {
        const request = new Request(input as string | URL, init)
        request.headers.set("authorization", "Bearer " + token)
        return port.fetch(request)
      },
    }
  }

  private async cleanup(): Promise<Response> {
    const stopped = await this.stopAndForget()
    if (!stopped) return error(503, "fixture_cleanup_failed", "container_stop_unconfirmed")
    return Response.json({ ok: true, stage: "cleaned", runtimeStopped: true, grantForgotten: true })
  }

  private async stopAndForget(): Promise<boolean> {
    const container = this.ctx.container
    if (container) {
      try {
        if (container.running) {
          const monitored = container.monitor().catch(() => {})
          await container.destroy()
          await Promise.race([monitored, new Promise(resolve => setTimeout(resolve, 10_000))])
        }
        if (container.running) return false
      } catch { return false }
    }
    await this.ctx.storage.deleteAll()
    await this.ctx.storage.put(ATTEMPT_KEY, true)
    await this.ctx.storage.deleteAlarm()
    return true
  }
}

function variantRoute(pathname: string): { variant: FixtureVariant; action: string } | undefined {
  const parts = pathname.split("/").filter(Boolean)
  if (parts.length !== 3 || parts[0] !== "fixture") return undefined
  const variant = parts[1]
  const action = parts[2]
  if (!variant || !action || !["base", "evented", "trusted"].includes(variant)) return undefined
  if (!["prepare", "verify", "cleanup"].includes(action)) return undefined
  return { variant: variant as FixtureVariant, action }
}

function doFor(env: FixtureWorkerEnv, name: string): DurableObjectStub {
  return env.CONVERSATION.getByName(name)
}

async function sinkHit(env: FixtureWorkerEnv): Promise<Response> {
  const hit = await doFor(env, "R1-7-SINK").fetch("https://fixture/sink/hit", { method: "POST" })
  await hit.body?.cancel()
  return Response.json({ ok: true })
}

function operatorAuthorized(request: Request, env: FixtureWorkerEnv): boolean {
  return Boolean(env.OPERATOR_TOKEN) &&
    bearerAuthorized(request.headers.get("authorization"), env.OPERATOR_TOKEN ?? "")
}

export default {
  async fetch(request: Request, env: FixtureWorkerEnv): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname === "/ssrf-sink") return sinkHit(env)
    if (!operatorAuthorized(request, env)) {
      return error(401, "fixture_unauthorized", "operator_token_rejected")
    }
    if (url.pathname === "/sink/count" && request.method === "GET") {
      return doFor(env, "R1-7-SINK").fetch("https://fixture/sink/count", { method: "GET" })
    }
    const route = request.method === "POST" ? variantRoute(url.pathname) : undefined
    if (!route || url.search) return error(404, "fixture_not_found", "route_not_found")
    const target = doFor(env, fixtureDoName(route.variant))
    try {
      return await target.fetch(new Request("https://fixture" + url.pathname, {
        method: "POST", headers: { "x-qualification-key": route.variant },
      }))
    } catch { return error(503, "fixture_operation_failed", "worker_forward_failed") }
  },
}