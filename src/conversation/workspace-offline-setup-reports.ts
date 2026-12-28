import type { WorkspaceCheckIntent } from "../workspace-check"
import {
  parseWorkspaceOfflineSetupReport, WORKSPACE_OFFLINE_SETUP_REPORT_MAX_BYTES,
  type WorkspaceOfflineSetupReport,
} from "../workspace-offline-setup-report"
import type { OfflineSetupCollectorConfig } from "../workspace-check-collector"
import { checkOfflineSetupCollectorConfig } from "../workspace-check-collector"
import type { Env } from "../env"
import { readWorkspaceCheckBytes, type ConversationWorkspaceChecks } from "./workspace-checks"
import { WorkspaceOfflineSetupReportStoreError } from "./workspace-offline-setup-report-store"
import { workspaceOfflineSetupReportsBackend as backend } from "../blood/api-workspace-offline-setup-reports"

interface ReplyPlan { kind: string; status: number; body: string; allow: string; cacheControl: string }

function reply(plan: ReplyPlan): Response {
  if (plan.kind === "text") return new Response(plan.body, { status: plan.status, headers: { "cache-control": plan.cacheControl, allow: plan.allow } })
  return Response.json(JSON.parse(plan.body) as unknown, { status: plan.status, headers: { "cache-control": plan.cacheControl } })
}

function samePin(left: OfflineSetupCollectorConfig | undefined, right: OfflineSetupCollectorConfig): boolean {
  return backend.workspaceOfflineSetupReportsSamePin({ left: left ?? null, right })
}

class OfflineSetupReportError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code) }
}

function requireReportConfig(report: WorkspaceOfflineSetupReport, config: OfflineSetupCollectorConfig): void {
  const gate = backend.workspaceOfflineSetupReportsConfigGate({ report, config })
  if (!gate.ok) throw new OfflineSetupReportError(gate.status, gate.code)
}

function requireReportIntent(report: WorkspaceOfflineSetupReport, intent: WorkspaceCheckIntent | undefined, now: number): asserts intent is WorkspaceCheckIntent {
  const gate = backend.workspaceOfflineSetupReportsIntentGate({ report, intent: intent ?? null, now })
  if (!gate.ok) throw new OfflineSetupReportError(gate.status, gate.code)
}

async function parseBody(request: Request): Promise<WorkspaceOfflineSetupReport> {
  try {
    const bytes = await readWorkspaceCheckBytes(request.body, WORKSPACE_OFFLINE_SETUP_REPORT_MAX_BYTES)
    return parseWorkspaceOfflineSetupReport(JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes)))
  } catch { throw new OfflineSetupReportError(400, "INVALID_OFFLINE_SETUP_REPORT") }
}

async function verifiedReportSource(checks: ConversationWorkspaceChecks, report: WorkspaceOfflineSetupReport, expected: NonNullable<Awaited<ReturnType<ConversationWorkspaceChecks["get"]>>>): Promise<boolean> {
  const source = await checks.readOfflineSetupSource(report.receipt.request.requestID)
  const decision = backend.workspaceOfflineSetupReportsVerifiedSource({ report, expected, source })
  if (decision.kind === "invalid") throw new Error("Offline setup report source is invalid.")
  return decision.kind === "match"
}

/** Authenticated host-only intake. It never enters ordinary check execution or global ownership. */
export async function workspaceOfflineSetupReportRequest(input: {
  request: Request; checks: ConversationWorkspaceChecks; config: OfflineSetupCollectorConfig | undefined; env: Env; now?: number
}): Promise<Response> {
  const { request, checks, config, env } = input
  const now = input.now ?? Date.now()
  const route = backend.workspaceOfflineSetupReportsRequestPlan({ method: request.method, configPresent: config !== undefined })
  if (route.action === "reply") return reply(route.reply)
  if (!config) return reply(backend.workspaceOfflineSetupReportsErrorPlan({ kind: "disabled", status: 503, code: "" }))
  let report: WorkspaceOfflineSetupReport
  try { report = await parseBody(request) }
  catch (error) {
    if (error instanceof OfflineSetupReportError) return reply(backend.workspaceOfflineSetupReportsErrorPlan({ kind: "invalid_report", status: error.status, code: error.code }))
    return reply(backend.workspaceOfflineSetupReportsErrorPlan({ kind: "unexpected", status: 503, code: "" }))
  }
  try {
    requireReportConfig(report, config)
    const expected = await checks.get(report.receipt.request.requestID)
    requireReportIntent(report, expected, now)
    if (!await verifiedReportSource(checks, report, expected)) throw new OfflineSetupReportError(409, "OFFLINE_SETUP_REPORT_SOURCE_MISMATCH")
    const retained = await checks.retainOfflineSetupReport(report, expected, now,
      () => samePin(checkOfflineSetupCollectorConfig(env), config))
    return reply(backend.workspaceOfflineSetupReportsSuccessPlan({ ack: retained.ack }))
  } catch (error) {
    if (error instanceof OfflineSetupReportError) return reply(backend.workspaceOfflineSetupReportsErrorPlan({ kind: "report", status: error.status, code: error.code }))
    if (error instanceof WorkspaceOfflineSetupReportStoreError) return reply(backend.workspaceOfflineSetupReportsErrorPlan({ kind: "store", status: error.status, code: error.code }))
    return reply(backend.workspaceOfflineSetupReportsErrorPlan({ kind: "unexpected", status: 503, code: "" }))
  }
}
