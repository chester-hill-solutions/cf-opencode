import type { Env } from "../env"
import { parseWorkspaceCheckRequest, type WorkspaceCheckIntent, type WorkspaceCheckRequest } from "../workspace-check"
import { readProjectSetupReportBody } from "../workspace-project-setup-ingress"
import { workspaceProjectSetupConfig, type WorkspaceProjectSetupConfig } from "../workspace-project-setup-policy"
import { WORKSPACE_PROJECT_SETUP_TIMEOUT_MS, workspaceProjectSetupArgv, type WorkspaceProjectSetupReport } from "../workspace-project-setup-report"
import { CheckError, readWorkspaceCheckBytes, type ConversationWorkspaceChecks } from "./workspace-checks"
import { WorkspaceProjectSetupIntakeError } from "./workspace-project-setup-report-store"
import { matchesProjectSetupIntent } from "./workspace-project-setup-source"

const noStore = { "cache-control": "no-store" }
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: noStore })
const refused = (status: number, code: string) => json({ error: "Project setup request could not be verified.", code }, status)
const postOnly = () => new Response("method not allowed", { status: 405, headers: { ...noStore, allow: "POST" } })

function stillApproved(env: Env, config: WorkspaceProjectSetupConfig): boolean {
  const current = workspaceProjectSetupConfig(env)
  return current?.approvalSHA256 === config.approvalSHA256 && current.collectorID === config.collectorID
}

async function readIntentBody(request: Request, config: WorkspaceProjectSetupConfig): Promise<WorkspaceCheckRequest> {
  try {
    const bytes = await readWorkspaceCheckBytes(request.body, 2048)
    const input = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes)) as Record<string, unknown>
    if (Object.keys(input).length !== 3 || input.approvalSHA256 !== config.approvalSHA256) throw new CheckError(409, "PROJECT_SETUP_APPROVAL_MISMATCH")
    return parseWorkspaceCheckRequest({ requestID: input.requestID, expectedBindingID: input.expectedBindingID,
      commitOID: config.approval.profile.source.commit, argv: workspaceProjectSetupArgv(config.approvalSHA256),
      imageID: config.approval.profile.checker.imageID, timeoutMs: WORKSPACE_PROJECT_SETUP_TIMEOUT_MS })
  } catch (error) {
    if (error instanceof CheckError) throw error
    throw new CheckError(400, "INVALID_PROJECT_SETUP_INTENT")
  }
}

export async function createProjectSetupIntent(request: Request, checks: ConversationWorkspaceChecks, env: Env): Promise<Response> {
  if (request.method !== "POST") return postOnly()
  const config = workspaceProjectSetupConfig(env)
  if (!config) return refused(503, "PROJECT_SETUP_DISABLED")
  try {
    const intent = await readIntentBody(request, config)
    return await checks.create(intent, { approval: config.approval, stillApproved: () => stillApproved(env, config) })
  } catch (error) {
    if (error instanceof CheckError) return refused(error.status, error.code)
    return refused(503, "PROJECT_SETUP_INTENT_UNAVAILABLE")
  }
}

function reportTimeMatches(report: WorkspaceProjectSetupReport, intent: WorkspaceCheckIntent): boolean {
  const { startedAt, finishedAt } = report.receipt
  return startedAt >= intent.createdAt - 60_000 && finishedAt <= Date.now() + 60_000 && finishedAt - startedAt <= intent.timeoutMs + 180_000
}

async function retainProjectSetup(report: WorkspaceProjectSetupReport, checks: ConversationWorkspaceChecks, env: Env, config: WorkspaceProjectSetupConfig) {
  const intent = await checks.get(report.receipt.requestID)
  if (!intent) return refused(404, "PROJECT_SETUP_INTENT_NOT_FOUND")
  if (!matchesProjectSetupIntent(intent, report) || !reportTimeMatches(report, intent)) return refused(409, "PROJECT_SETUP_INTENT_MISMATCH")
  await checks.verifyProjectSetupSource(intent, config.approval)
  return json(await checks.projectSetupReports.retain(report, intent, () => stillApproved(env, config)))
}

export async function retainProjectSetupReport(request: Request, checks: ConversationWorkspaceChecks, env: Env): Promise<Response> {
  if (request.method !== "POST") return postOnly()
  const config = workspaceProjectSetupConfig(env)
  if (!config) return refused(503, "PROJECT_SETUP_DISABLED")
  const report = await readProjectSetupReportBody(request).catch(() => undefined)
  if (!report) return refused(400, "INVALID_PROJECT_SETUP_REPORT")
  if (report.collectorID !== config.collectorID || report.receipt.approvalSHA256 !== config.approvalSHA256) return refused(403, "PROJECT_SETUP_APPROVAL_MISMATCH")
  try { return await retainProjectSetup(report, checks, env, config) }
  catch (error) {
    if (error instanceof WorkspaceProjectSetupIntakeError) return refused(error.status, error.code)
    return refused(503, "PROJECT_SETUP_REPORT_UNAVAILABLE")
  }
}
