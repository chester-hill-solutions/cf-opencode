import type { WorkspaceCheckCollectorReplyJson as ReplyPlan } from "./blood/api-workspace-check-collector"
import { reply } from "./workspace-collector-reply"
import type { Env } from "./env"
import { workspaceCheckCollectorBackend as backend } from "./blood/api-workspace-check-collector"
import { parseWorkspaceCheckCollectorClaimRequest, parseWorkspaceCheckExecution, WorkspaceCheckDispatchError } from "./workspace-check-dispatch"
import { readWorkspaceCheckBytes } from "./conversation/workspace-checks"
import {
  parseWorkspaceOfflineSetupReport, workspaceOfflineSetupReportSHA256,
  WORKSPACE_OFFLINE_SETUP_REPORT_MAX_BYTES, WORKSPACE_OFFLINE_SETUP_REPORTS_SEGMENT, type WorkspaceOfflineSetupReport,
} from "./workspace-offline-setup-report"
import { legacySettings } from "./vault"
import { workspaceProjectSetupReportIngress } from "./workspace-project-setup-ingress"
import { forwardWorkspaceSetupReport } from "./workspace-setup-report-forward"

export interface CheckCollectorOwner { conversationKey: string; collectorID: string; claimRequestID: string; imageID: string; claimedAt: number }
export interface OfflineSetupCollectorConfig { collectorID: string; imageID: string; platform: "linux/amd64" | "linux/arm64" }
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { "cache-control": "no-store" } })

interface AccessPlan { action: string; reply: ReplyPlan; collectorID: string; imageID: string }
interface RoutePlan { kind: string; reply: ReplyPlan; key: string; attemptID: string; operation: string; source: boolean }
type ActorCall = (key: string, path: string, init?: RequestInit) => Promise<Response>
type OwnerCall = (operation: string, body?: unknown) => Promise<Response>
interface RouteContext { request: Request; access: AccessPlan; actor: ActorCall; ownerCall: OwnerCall }

function collectorEnv(env: Env) {
  return {
    collectorToken: env.CHECK_COLLECTOR_TOKEN === env.OPERATOR_TOKEN ? undefined : env.CHECK_COLLECTOR_TOKEN,
    collectorID: env.CHECK_COLLECTOR_ID,
    imageID: env.CHECK_RUNNER_IMAGE_ID,
    setupImageID: env.CHECK_SETUP_IMAGE_ID,
    timeoutText: env.CHECK_RUNNER_TIMEOUT_MS,
    platform: env.CHECK_RUNNER_PLATFORM,
    machineIdentity: env.CHECK_RUNNER_MACHINE_IDENTITY_SHA256 === undefined ? undefined
      : typeof env.CHECK_RUNNER_MACHINE_IDENTITY_SHA256 === "string" ? env.CHECK_RUNNER_MACHINE_IDENTITY_SHA256 : "",
  }
}

export function checkCollectorConfig(env: Env): { collectorID: string; imageID: string; timeoutMs: number; platform: "linux/amd64" | "linux/arm64"; machineIdentitySHA256?: string } {
  const result = backend.workspaceCheckCollectorConfig(collectorEnv(env))
  if (!result.ok || result.value === null) throw new Error(result.error)
  return result.value
}
/** Offline setup reports use an independent image pin, but the collector identity and platform remain shared. */
export function checkOfflineSetupCollectorConfig(env: Env): OfflineSetupCollectorConfig | undefined {
  return backend.workspaceCheckCollectorOfflineConfig(collectorEnv(env)) ?? undefined
}
export function sameCheckCollectorOwner(left: CheckCollectorOwner, right: CheckCollectorOwner): boolean {
  return backend.workspaceCheckCollectorOwnerMatches({ left, right })
}
function ownerForBlood(value: unknown): unknown {
  if (value === undefined) return { __aboiteauUndefined__: true }
  if (value === null || typeof value !== "object") return value
  if (Array.isArray(value)) return value
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) out[key] = item === undefined ? { __aboiteauUndefined__: true } : item
  return out
}
export function parseCheckCollectorOwner(value: unknown): CheckCollectorOwner {
  const result = backend.workspaceCheckCollectorParseOwner(ownerForBlood(value))
  if (!result.ok || result.value === null) {
    if (result.code === "WorkspaceCheckDispatchError") throw new WorkspaceCheckDispatchError()
    throw new Error(result.error)
  }
  return result.value
}

async function readSetupReport(request: Request): Promise<WorkspaceOfflineSetupReport | undefined> {
  try {
    const bytes = await readWorkspaceCheckBytes(request.body, WORKSPACE_OFFLINE_SETUP_REPORT_MAX_BYTES)
    return parseWorkspaceOfflineSetupReport(JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes)))
  } catch { return undefined }
}

async function forwardSetupReport(env: Env, key: string, report: WorkspaceOfflineSetupReport): Promise<Response> {
  return forwardWorkspaceSetupReport(env, key, {
    path: `/workspace/check-collector/${WORKSPACE_OFFLINE_SETUP_REPORTS_SEGMENT}`, body: report,
    requestID: report.receipt.request.requestID, reportSHA256: workspaceOfflineSetupReportSHA256(report), mismatch: "offline setup acknowledgement unavailable",
  })
}

async function handleOfflineSetupReport(request: Request, env: Env, rawKey: string): Promise<Response> {
  // Offline intake authenticates before reporting a misconfigured collector.
  // Blood's apiToken field needs only the alias, never a distinct operator token.
  const collectorToken = env.CHECK_COLLECTOR_TOKEN
  const plan = backend.workspaceCheckCollectorOfflinePlan({
    env: { ...collectorEnv(env), collectorToken, apiToken: collectorToken === env.OPERATOR_TOKEN ? collectorToken : undefined },
    authorization: request.headers.get("authorization") ?? "",
    method: request.method,
    rawKey,
  })
  if (plan.action === "reply") return reply(plan.reply)
  const report = await readSetupReport(request)
  if (!report) {
    return reply(backend.workspaceCheckCollectorOfflineReportPlan({
      present: false, report: null, collectorID: plan.collectorID, imageID: plan.imageID, platform: plan.platform,
    }).reply)
  }
  const gate = backend.workspaceCheckCollectorOfflineReportPlan({
    present: true, report, collectorID: plan.collectorID, imageID: plan.imageID, platform: plan.platform,
  })
  if (gate.action === "reply") return reply(gate.reply)
  try { return await forwardSetupReport(env, plan.key, report) }
  catch { return reply(backend.workspaceCheckCollectorCatchReply({ kind: "offlineForward" })) }
}

/** Keep setup reporting separate from ordinary collector claims and global ownership. */
export function handleCheckCollectorRequest(request: Request, env: Env, pathname: string): Promise<Response> {
  const route = backend.workspaceCheckCollectorRequestRoute({ pathname })
  return workspaceProjectSetupReportIngress(request, env, pathname) ?? (route.kind === "offline" ? handleOfflineSetupReport(request, env, route.rawKey) : handleCheckCollector(request, env))
}

async function claimResponse(key: string, { request, access, actor, ownerCall }: RouteContext): Promise<Response> {
  const body = parseWorkspaceCheckCollectorClaimRequest(JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(await readWorkspaceCheckBytes(request.body, 2048))))
  const plan = backend.workspaceCheckCollectorClaimBodyPlan({
    collectorID: body.collectorID, imageID: body.imageID,
    configCollectorID: access.collectorID, configImageID: access.imageID,
  })
  if (plan.action === "reply") return reply(plan.reply)
  const owner: CheckCollectorOwner = { ...body, conversationKey: key, claimedAt: Date.now() }
  if (plan.action === "lookupOwner") {
    const previous = await ownerCall("")
    const previousGate = backend.workspaceCheckCollectorOwnerGate({ ok: previous.ok })
    if (previousGate.action === "reply") return reply(previousGate.reply)
    const stored = (await previous.json() as { owner: CheckCollectorOwner | null }).owner
    const storedGate = backend.workspaceCheckCollectorClaimStoredOwnerGate({
      key, collectorID: body.collectorID, claimRequestID: body.claimRequestID, imageID: body.imageID, stored,
    })
    if (storedGate.action === "reply") return reply(storedGate.reply)
  }
  const acquire = await ownerCall("/acquire", owner)
  const acquireGate = backend.workspaceCheckCollectorAcquireGate({ ok: acquire.ok, status: acquire.status })
  if (acquireGate.action === "reply") return reply(acquireGate.reply)
  // An ambiguous actor response retains the global owner; never infer no execution.
  const result = await actor(key, "/claim", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
  if (!result.ok) return result
  const ack = await result.json() as { claim: unknown }
  const release = backend.workspaceCheckCollectorClaimReleaseAction({ ack })
  if (release === "throw") throw new TypeError("collector acknowledgement is unavailable")
  if (release === "release") await ownerCall("/release", owner)
  return json(ack)
}

async function executeResponse(route: RoutePlan, { request, access, actor, ownerCall }: RouteContext): Promise<Response> {
  const body = await readWorkspaceCheckBytes(request.body, 200_000)
  const result = await actor(route.key, `/attempts/${route.attemptID}/${route.operation}`, { method: "POST", headers: { "content-type": "application/json" }, body: new Uint8Array(body) })
  if (!result.ok) return result
  const ack = await result.json() as { execution: unknown }
  const execution = parseWorkspaceCheckExecution(ack.execution)
  const plan = backend.workspaceCheckCollectorCompletionPlan({ attemptID: route.attemptID, collectorID: access.collectorID, execution })
  if (plan.action === "reply") return reply(plan.reply)
  if (plan.releaseRequired) {
    const current = await ownerCall("")
    const currentGate = backend.workspaceCheckCollectorReleaseGate({ ok: current.ok })
    if (currentGate.action === "reply") return reply(currentGate.reply)
    const owner = (await current.json() as { owner: CheckCollectorOwner | null }).owner
    if (backend.workspaceCheckCollectorReleaseOwnerMatches({ key: route.key, execution, owner })) {
      const released = await ownerCall("/release", owner)
      const releaseGate = backend.workspaceCheckCollectorReleaseGate({ ok: released.ok })
      if (releaseGate.action === "reply") return reply(releaseGate.reply)
    }
  }
  return json({ execution })
}

async function routedResponse(route: RoutePlan, context: RouteContext): Promise<Response> {
  if (route.kind === "reply") return reply(route.reply)
  if (route.kind === "claim") return claimResponse(route.key, context)
  if (route.kind === "read") return context.actor(route.key, `/attempts/${route.attemptID}/${route.operation}`)
  return executeResponse(route, context)
}

/** Host-only HTTP authority: ordinary API authorization cannot reach actor completion. */
export async function handleCheckCollector(request: Request, env: Env): Promise<Response> {
  try {
    const access = backend.workspaceCheckCollectorAccessPlan({
      env: collectorEnv(env),
      authorization: request.headers.get("authorization") ?? "",
    })
    if (access.action === "reply") return reply(access.reply)
    const url = new URL(request.url), settings = legacySettings(env)
    const cursor = url.searchParams.get("cursor") ?? ""
    const route = backend.workspaceCheckCollectorApiRoute({ pathname: url.pathname, method: request.method, cursor })
    const actor: ActorCall = (key, path, init) => {
      const headers = new Headers(init?.headers); headers.set("x-conversation-key", key)
      return env.CONVERSATION.getByName(key).fetch(`https://conversation/workspace/check-collector${path}`, { ...init, headers })
    }
    const ownerCall: OwnerCall = (operation, body) => settings.fetch(`https://settings/check-collector-owner${operation}`, {
      method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const context: RouteContext = { request, access, actor, ownerCall }
    if (route.kind !== "pending") return await routedResponse(route, context)
    const page = await settings.fetch(`https://settings/check-conversations?cursor=${encodeURIComponent(cursor)}`)
    const pageGate = backend.workspaceCheckCollectorDiscoveryGate({ ok: page.ok })
    if (pageGate.action === "reply") return reply(pageGate.reply)
    const { conversations, nextCursor } = await page.json() as { conversations: { key: string }[]; nextCursor: string | null }
    const pending: unknown[] = []
    for (const item of conversations) {
      const result = await actor(item.key, "/pending")
      // Do not silently hide an owned/queued actor if its state cannot be read.
      const resultGate = backend.workspaceCheckCollectorDiscoveryGate({ ok: result.ok })
      if (resultGate.action === "reply") return reply(resultGate.reply)
      pending.push(...(await result.json() as { pending: unknown[] }).pending)
    }
    const ownerResponse = await ownerCall("")
    const ownerGate = backend.workspaceCheckCollectorOwnerGate({ ok: ownerResponse.ok })
    if (ownerGate.action === "reply") return reply(ownerGate.reply)
    return json({ pending, nextCursor, owner: (await ownerResponse.json() as { owner: unknown }).owner })
  } catch {
    return reply(backend.workspaceCheckCollectorCatchReply({ kind: "operation" }))
  }
}
