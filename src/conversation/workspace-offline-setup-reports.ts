import { sameWorkspaceCheckRequest, type WorkspaceCheckIntent } from "../workspace-check"
import {
  parseWorkspaceOfflineSetupReport, workspaceOfflineSetupEvidence, WORKSPACE_OFFLINE_SETUP_REPORT_MAX_BYTES,
  type WorkspaceOfflineSetupReport,
} from "../workspace-offline-setup-report"
import type { OfflineSetupCollectorConfig } from "../workspace-check-collector"
import { checkOfflineSetupCollectorConfig } from "../workspace-check-collector"
import type { Env } from "../env"
import { readWorkspaceCheckBytes, type ConversationWorkspaceChecks } from "./workspace-checks"
import { WorkspaceOfflineSetupReportStoreError } from "./workspace-offline-setup-report-store"

const noStore = { "cache-control": "no-store" }
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: noStore })

function refused(status: number, code: string) { return json({ error: "Offline setup report could not be retained.", code }, status) }
function samePin(left: OfflineSetupCollectorConfig | undefined, right: OfflineSetupCollectorConfig): boolean {
  return Boolean(left && left.collectorID === right.collectorID && left.imageID === right.imageID && left.platform === right.platform)
}

function validReportTime(report: WorkspaceOfflineSetupReport, createdAt: number, now: number): boolean {
  const receipt = report.receipt
  return receipt.startedAt >= createdAt - 60_000 && receipt.finishedAt >= receipt.startedAt &&
    receipt.finishedAt <= now + 60_000 && receipt.finishedAt - receipt.startedAt <= receipt.request.timeoutMs + 180_000
}

function reportMatchesConfig(report: WorkspaceOfflineSetupReport, config: OfflineSetupCollectorConfig): boolean {
  return report.collectorID === config.collectorID && report.receipt.request.imageID === config.imageID && report.receipt.platform === config.platform
}

function reportMatchesIntent(report: WorkspaceOfflineSetupReport, intent: WorkspaceCheckIntent | undefined, now: number): intent is WorkspaceCheckIntent {
  if (!intent || intent.status !== "exported" || !intent.source) return false
  const receipt = report.receipt
  return sameWorkspaceCheckRequest(receipt.request, intent) && JSON.stringify(receipt.binding) === JSON.stringify(intent.binding) &&
    receipt.treeOID === intent.source.treeOID && receipt.sourceSHA256 === intent.source.sourceSHA256 && validReportTime(report, intent.createdAt, now)
}

class OfflineSetupReportError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code) }
}

function requireReportConfig(report: WorkspaceOfflineSetupReport, config: OfflineSetupCollectorConfig): void {
  if (!reportMatchesConfig(report, config)) throw new OfflineSetupReportError(403, "OFFLINE_SETUP_REPORT_CONFIG_MISMATCH")
}

function requireReportIntent(report: WorkspaceOfflineSetupReport, intent: WorkspaceCheckIntent | undefined, now: number): asserts intent is WorkspaceCheckIntent {
  if (!intent) throw new OfflineSetupReportError(404, "WORKSPACE_CHECK_NOT_FOUND")
  if (!reportMatchesIntent(report, intent, now)) throw new OfflineSetupReportError(409, "OFFLINE_SETUP_REPORT_INTENT_MISMATCH")
}

async function parseBody(request: Request): Promise<WorkspaceOfflineSetupReport> {
  try {
    const bytes = await readWorkspaceCheckBytes(request.body, WORKSPACE_OFFLINE_SETUP_REPORT_MAX_BYTES)
    return parseWorkspaceOfflineSetupReport(JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes)))
  } catch { throw new OfflineSetupReportError(400, "INVALID_OFFLINE_SETUP_REPORT") }
}

async function verifiedReportSource(checks: ConversationWorkspaceChecks, report: WorkspaceOfflineSetupReport, expected: NonNullable<Awaited<ReturnType<ConversationWorkspaceChecks["get"]>>>) {
  const source = await checks.readOfflineSetupSource(report.receipt.request.requestID)
  if (JSON.stringify(source.intent) !== JSON.stringify(expected) || source.identity.commit !== expected.commitOID ||
    source.identity.tree !== report.receipt.treeOID || source.identity.snapshotSHA256 !== report.receipt.sourceSHA256) return false
  return JSON.stringify(report.setup) === JSON.stringify(workspaceOfflineSetupEvidence(source))
}

/** Authenticated host-only intake. It never enters ordinary check execution or global ownership. */
export async function workspaceOfflineSetupReportRequest(input: {
  request: Request; checks: ConversationWorkspaceChecks; config: OfflineSetupCollectorConfig | undefined; env: Env; now?: number
}): Promise<Response> {
  const { request, checks, config, env } = input
  const now = input.now ?? Date.now()
  if (request.method !== "POST") return new Response("method not allowed", { status: 405, headers: { ...noStore, allow: "POST" } })
  if (!config) return refused(503, "OFFLINE_SETUP_REPORTS_DISABLED")
  let report: WorkspaceOfflineSetupReport
  try { report = await parseBody(request) }
  catch (error) {
    if (error instanceof OfflineSetupReportError) return refused(error.status, error.code)
    return refused(503, "OFFLINE_SETUP_REPORT_UNAVAILABLE")
  }
  try {
    requireReportConfig(report, config)
    const expected = await checks.get(report.receipt.request.requestID)
    requireReportIntent(report, expected, now)
    if (!await verifiedReportSource(checks, report, expected)) throw new OfflineSetupReportError(409, "OFFLINE_SETUP_REPORT_SOURCE_MISMATCH")
    const retained = await checks.retainOfflineSetupReport(report, expected, now,
      () => samePin(checkOfflineSetupCollectorConfig(env), config))
    return json(retained.ack)
  } catch (error) {
    if (error instanceof OfflineSetupReportError) return refused(error.status, error.code)
    if (error instanceof WorkspaceOfflineSetupReportStoreError) return refused(error.status, error.code)
    return refused(503, "OFFLINE_SETUP_REPORT_UNAVAILABLE")
  }
}
