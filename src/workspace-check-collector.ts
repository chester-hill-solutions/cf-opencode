import type { Env } from "./env"
import { bearerAuthorized } from "./control-auth"
import { CHECK_UUID, parseWorkspaceCheckCollectorClaimRequest, parseWorkspaceCheckExecution } from "./workspace-check-dispatch"
import { readWorkspaceCheckBytes } from "./conversation/workspace-checks"
import {
  parseWorkspaceOfflineSetupReport, parseWorkspaceOfflineSetupReportAck, workspaceOfflineSetupReportSHA256,
  WORKSPACE_OFFLINE_SETUP_REPORT_MAX_BYTES, WORKSPACE_OFFLINE_SETUP_REPORTS_SEGMENT, type WorkspaceOfflineSetupReport,
} from "./workspace-offline-setup-report"
import { legacySettings } from "./vault"

export interface CheckCollectorOwner { conversationKey: string; collectorID: string; claimRequestID: string; imageID: string; claimedAt: number }
export interface OfflineSetupCollectorConfig { collectorID: string; imageID: string; platform: "linux/amd64" | "linux/arm64" }
const KEY = /^[A-Za-z0-9:.\\_-]{1,256}$/
const IMAGE = /^sha256:[a-f0-9]{64}$/
const setupReportPath = new RegExp(`^/api/check-collector/conversations/([^/]+)/${WORKSPACE_OFFLINE_SETUP_REPORTS_SEGMENT}$`)
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { "cache-control": "no-store" } })
function validCollectorToken(env: Env): boolean {
  const token = env.CHECK_COLLECTOR_TOKEN
  return !!token && token.length >= 32 && !/[\s\x00-\x1f\x7f]/.test(token) && token !== env.API_TOKEN
}
function machineIdentityPin(value: string | undefined): string | undefined {
  if (value !== undefined && !/^[a-f0-9]{64}$/.test(value)) throw new Error("Check collector is not configured")
  return value
}
function withMachineIdentity<T extends { collectorID: string; imageID: string; timeoutMs: number; platform: "linux/amd64" | "linux/arm64" }>(config: T, identity: string | undefined) {
  return identity === undefined ? config : { ...config, machineIdentitySHA256: identity }
}
export function checkCollectorConfig(env: Env): { collectorID: string; imageID: string; timeoutMs: number; platform: "linux/amd64" | "linux/arm64"; machineIdentitySHA256?: string } {
  const timeoutMs = Number(env.CHECK_RUNNER_TIMEOUT_MS ?? "120000")
  const platform = env.CHECK_RUNNER_PLATFORM ?? "linux/amd64"
  const machineIdentitySHA256 = machineIdentityPin(env.CHECK_RUNNER_MACHINE_IDENTITY_SHA256)
  if (!validCollectorToken(env) ||
    !env.CHECK_COLLECTOR_ID || !CHECK_UUID.test(env.CHECK_COLLECTOR_ID) || !env.CHECK_RUNNER_IMAGE_ID || !IMAGE.test(env.CHECK_RUNNER_IMAGE_ID) ||
    !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000 || (platform !== "linux/amd64" && platform !== "linux/arm64")) throw new Error("Check collector is not configured")
  return withMachineIdentity({ collectorID: env.CHECK_COLLECTOR_ID, imageID: env.CHECK_RUNNER_IMAGE_ID, timeoutMs, platform }, machineIdentitySHA256)
}
/** Offline setup reports use an independent image pin, but the collector identity and platform remain shared. */
export function checkOfflineSetupCollectorConfig(env: Env): OfflineSetupCollectorConfig | undefined {
  if (!validCollectorToken(env) || env.CHECK_COLLECTOR_TOKEN === env.MCP_TOKEN) return undefined
  const { CHECK_COLLECTOR_ID: collectorID, CHECK_SETUP_IMAGE_ID: imageID } = env
  const platform = env.CHECK_RUNNER_PLATFORM ?? "linux/amd64"
  if (!collectorID || !CHECK_UUID.test(collectorID) || !imageID || !IMAGE.test(imageID) ||
    (platform !== "linux/amd64" && platform !== "linux/arm64")) return undefined
  return { collectorID, imageID, platform }
}
export function sameCheckCollectorOwner(left: CheckCollectorOwner, right: CheckCollectorOwner): boolean {
  return left.conversationKey === right.conversationKey && left.collectorID === right.collectorID && left.claimRequestID === right.claimRequestID && left.imageID === right.imageID
}
export function parseCheckCollectorOwner(value: unknown): CheckCollectorOwner {
  const body = value as Record<string, unknown>
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 5 || typeof body.conversationKey !== "string" || !KEY.test(body.conversationKey) ||
    !Number.isSafeInteger(body.claimedAt) || (body.claimedAt as number) < 0) throw new Error("Invalid collector owner")
  const claim = parseWorkspaceCheckCollectorClaimRequest({ collectorID: body.collectorID, claimRequestID: body.claimRequestID, imageID: body.imageID })
  return { conversationKey: body.conversationKey, ...claim, claimedAt: body.claimedAt as number }
}

async function readSetupReport(request: Request): Promise<WorkspaceOfflineSetupReport | undefined> {
  try {
    const bytes = await readWorkspaceCheckBytes(request.body, WORKSPACE_OFFLINE_SETUP_REPORT_MAX_BYTES)
    return parseWorkspaceOfflineSetupReport(JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes)))
  } catch { return undefined }
}

function sameSetupCollector(report: WorkspaceOfflineSetupReport, config: OfflineSetupCollectorConfig): boolean {
  return report.collectorID === config.collectorID && report.receipt.request.imageID === config.imageID &&
    report.receipt.platform === config.platform
}

async function forwardSetupReport(env: Env, key: string, report: WorkspaceOfflineSetupReport): Promise<Response> {
  const result = await env.CONVERSATION.getByName(key).fetch(`https://conversation/workspace/check-collector/${WORKSPACE_OFFLINE_SETUP_REPORTS_SEGMENT}`, {
    method: "POST", headers: { "x-conversation-key": key, "content-type": "application/json" }, body: JSON.stringify(report),
  })
  if (!result.ok) return result
  const ack = parseWorkspaceOfflineSetupReportAck(await result.json())
  if (ack.requestID !== report.receipt.request.requestID || ack.reportSHA256 !== workspaceOfflineSetupReportSHA256(report)) {
    return json({ error: "offline setup acknowledgement unavailable" }, 503)
  }
  return json(ack)
}

function setupConversationKey(rawKey: string): string | undefined {
  try {
    const key = decodeURIComponent(rawKey)
    return KEY.test(key) ? key : undefined
  } catch { return undefined }
}

async function handleOfflineSetupReport(request: Request, env: Env, rawKey: string): Promise<Response> {
  const token = env.CHECK_COLLECTOR_TOKEN
  if (!token || !bearerAuthorized(request.headers.get("authorization") ?? "", token)) return json({ error: "unauthorized" }, 401)
  if (request.method !== "POST") return new Response("method not allowed", { status: 405, headers: { allow: "POST" } })
  const config = checkOfflineSetupCollectorConfig(env)
  if (!config) return json({ error: "offline setup reporting is not configured" }, 503)
  const key = setupConversationKey(rawKey)
  if (!key) return json({ error: "invalid conversation key" }, 400)
  const report = await readSetupReport(request)
  if (!report) return json({ error: "invalid offline setup report" }, 400)
  if (!sameSetupCollector(report, config)) return json({ error: "offline setup collector configuration mismatch" }, 403)
  try { return await forwardSetupReport(env, key, report) }
  catch { return json({ error: "offline setup report is unavailable" }, 503) }
}

/** Keep setup reporting separate from ordinary collector claims and global ownership. */
export function handleCheckCollectorRequest(request: Request, env: Env, pathname: string): Promise<Response> {
  const setupKey = setupReportPath.exec(pathname)?.[1]
  return setupKey ? handleOfflineSetupReport(request, env, setupKey) : handleCheckCollector(request, env)
}

/** Host-only HTTP authority: ordinary API authorization cannot reach actor completion. */
export async function handleCheckCollector(request: Request, env: Env): Promise<Response> {
  try {
    const config = checkCollectorConfig(env)
    if (!bearerAuthorized(request.headers.get("authorization") ?? "", env.CHECK_COLLECTOR_TOKEN!)) return json({ error: "unauthorized" }, 401)
    const url = new URL(request.url), settings = legacySettings(env)
    const actor = (key: string, path: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers); headers.set("x-conversation-key", key)
      return env.CONVERSATION.getByName(key).fetch(`https://conversation/workspace/check-collector${path}`, { ...init, headers })
    }
    const ownerCall = (operation: string, body?: unknown) => settings.fetch(`https://settings/check-collector-owner${operation}`, {
      method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    if (url.pathname === "/api/check-collector/pending") {
      if (request.method !== "GET") return new Response("method not allowed", { status: 405, headers: { allow: "GET" } })
      const cursor = url.searchParams.get("cursor") ?? ""
      if (cursor && !KEY.test(cursor)) return json({ error: "invalid cursor" }, 400)
      const page = await settings.fetch(`https://settings/check-conversations?cursor=${encodeURIComponent(cursor)}`)
      if (!page.ok) return json({ error: "check discovery unavailable" }, 503)
      const { conversations, nextCursor } = await page.json() as { conversations: { key: string }[]; nextCursor: string | null }
      const pending: unknown[] = []
      for (const item of conversations) {
        const result = await actor(item.key, "/pending")
        // Do not silently hide an owned/queued actor if its state cannot be read.
        if (!result.ok) return json({ error: "check discovery unavailable" }, 503)
        pending.push(...(await result.json() as { pending: unknown[] }).pending)
      }
      const ownerResponse = await ownerCall("")
      if (!ownerResponse.ok) return json({ error: "check owner unavailable" }, 503)
      return json({ pending, nextCursor, owner: (await ownerResponse.json() as { owner: unknown }).owner })
    }
    const match = /^\/api\/check-collector\/conversations\/([^/]+)\/(claim|attempts\/([a-f0-9-]+)\/(source|freshness|complete|reconcile))$/.exec(url.pathname)
    if (!match) return json({ error: "not found" }, 404)
    let key: string
    try { key = decodeURIComponent(match[1]!) } catch { return json({ error: "invalid conversation key" }, 400) }
    if (!KEY.test(key)) return json({ error: "invalid conversation key" }, 400)
    if (match[2] === "claim") {
      if (request.method !== "POST") return new Response("method not allowed", { status: 405, headers: { allow: "POST" } })
      const body = parseWorkspaceCheckCollectorClaimRequest(JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(await readWorkspaceCheckBytes(request.body, 2048))))
      if (body.collectorID !== config.collectorID) return json({ error: "collector mismatch" }, 403)
      const owner: CheckCollectorOwner = { ...body, conversationKey: key, claimedAt: Date.now() }
      if (body.imageID !== config.imageID) {
        const previous = await ownerCall("")
        if (!previous.ok) return json({ error: "check owner unavailable" }, 503)
        const stored = (await previous.json() as { owner: CheckCollectorOwner | null }).owner
        if (!stored || !sameCheckCollectorOwner(stored, owner)) return json({ error: "collector mismatch" }, 403)
      }
      const acquire = await ownerCall("/acquire", owner)
      if (!acquire.ok) return json({ error: "collector has an unresolved global owner", code: "CHECK_COLLECTOR_BUSY" }, acquire.status)
      // An ambiguous actor response retains the global owner; never infer no execution.
      const result = await actor(key, "/claim", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
      if (!result.ok) return result
      const ack = await result.json() as { claim: unknown }
      if (ack.claim === null) await ownerCall("/release", owner)
      return json(ack)
    }
    const operation = match[4]!, attemptID = match[3]!
    if (!CHECK_UUID.test(attemptID)) return json({ error: "invalid attempt" }, 400)
    if (operation === "source" || operation === "freshness") {
      if (request.method !== "GET") return new Response("method not allowed", { status: 405, headers: { allow: "GET" } })
      return actor(key, `/attempts/${attemptID}/${operation}`)
    }
    if (request.method !== "POST") return new Response("method not allowed", { status: 405, headers: { allow: "POST" } })
    const body = await readWorkspaceCheckBytes(request.body, 200_000)
    const result = await actor(key, `/attempts/${attemptID}/${operation}`, { method: "POST", headers: { "content-type": "application/json" }, body: new Uint8Array(body) })
    if (!result.ok) return result
    const ack = await result.json() as { execution: unknown }
    const execution = parseWorkspaceCheckExecution(ack.execution)
    if (execution.attempt?.attemptID !== attemptID || execution.attempt.collectorID !== config.collectorID) return json({ error: "collector acknowledgement unavailable" }, 503)
    if (execution.receipt?.cleanupConfirmed || execution.cleanupReconciledAt !== null) {
      const current = await ownerCall("")
      if (!current.ok) return json({ error: "collector owner release is pending; retry the same completion" }, 503)
      const owner = (await current.json() as { owner: CheckCollectorOwner | null }).owner
      if (owner && owner.conversationKey === key && owner.collectorID === execution.attempt.collectorID && owner.claimRequestID === execution.attempt.claimRequestID) {
        const released = await ownerCall("/release", owner)
        if (!released.ok) return json({ error: "collector owner release is pending; retry the same completion" }, 503)
      }
    }
    return json({ execution })
  } catch {
    return json({ error: "Check collector operation is unavailable or invalid." }, 503)
  }
}
