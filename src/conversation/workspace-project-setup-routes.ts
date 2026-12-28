import type { Env } from "../env"
import { workspaceProjectSetupRoutesBackend as backend } from "../blood/api-workspace-project-setup-routes"
import type { WorkspaceProjectSetupRoutesGateJson, WorkspaceProjectSetupRoutesMethodJson } from "../blood/api-workspace-project-setup-routes"
import { readProjectSetupReportBody } from "../workspace-project-setup-ingress"
import { workspaceProjectSetupConfig, type WorkspaceProjectSetupConfig } from "../workspace-project-setup-policy"
import type { WorkspaceProjectSetupReport } from "../workspace-project-setup-report"
import { CheckError, readWorkspaceCheckBytes, type ConversationWorkspaceChecks } from "./workspace-checks"
import { WorkspaceProjectSetupIntakeError } from "./workspace-project-setup-report-store"
import type { WorkspaceCheckRequest } from "../workspace-check"

const noStore = { "cache-control": "no-store" }
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: noStore })
const refused = (plan: WorkspaceProjectSetupRoutesGateJson) => Response.json({ error: plan.error, code: plan.code },
  { status: plan.status, headers: { "cache-control": plan.cacheControl } })
const postOnly = (plan: WorkspaceProjectSetupRoutesMethodJson) => new Response(plan.message,
  { status: plan.status, headers: { "cache-control": plan.cacheControl, allow: plan.allow } })

function stillApproved(env: Env, config: WorkspaceProjectSetupConfig): boolean {
  const current = workspaceProjectSetupConfig(env)
  return backend.workspaceProjectSetupStillApproved({
    current: current ? { approvalSHA256: current.approvalSHA256, collectorID: current.collectorID } : null,
    approvalSHA256: config.approvalSHA256,
    collectorID: config.collectorID,
  })
}

function entryGate(request: Request, env: Env): { response: Response } | { config: WorkspaceProjectSetupConfig } {
  const method = backend.workspaceProjectSetupMethod({ method: request.method })
  if (method.kind !== "proceed") return { response: postOnly(method) }
  const config = workspaceProjectSetupConfig(env)
  const configGate = backend.workspaceProjectSetupConfigGate({ configPresent: config !== undefined })
  if (!config || configGate.kind !== "proceed") return { response: refused(configGate) }
  return { config }
}

async function readIntentBody(request: Request, config: WorkspaceProjectSetupConfig): Promise<WorkspaceCheckRequest> {
  try {
    const bytes = await readWorkspaceCheckBytes(request.body, 2048)
    const input = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes))
    const plan = backend.workspaceProjectSetupIntentInput({
      input,
      approvalSHA256: config.approvalSHA256,
      commitOID: config.approval.profile.source.commit,
      imageID: config.approval.profile.checker.imageID,
    })
    if (!plan.ok || plan.request === null) throw new CheckError(plan.status, plan.code)
    return plan.request
  } catch (error) {
    if (error instanceof CheckError) throw error
    throw new CheckError(400, "INVALID_PROJECT_SETUP_INTENT")
  }
}

export async function createProjectSetupIntent(request: Request, checks: ConversationWorkspaceChecks, env: Env): Promise<Response> {
  const entry = entryGate(request, env)
  if ("response" in entry) return entry.response
  const config = entry.config
  try {
    const intent = await readIntentBody(request, config)
    return await checks.create(intent, { approval: config.approval, stillApproved: () => stillApproved(env, config) })
  } catch (error) {
    if (error instanceof CheckError) {
      return refused(backend.workspaceProjectSetupCreateErrorPlan({ isCheckError: true, status: error.status, code: error.code }))
    }
    return refused(backend.workspaceProjectSetupCreateErrorPlan({ isCheckError: false, status: 0, code: "" }))
  }
}

async function retainProjectSetup(report: WorkspaceProjectSetupReport, checks: ConversationWorkspaceChecks, env: Env, config: WorkspaceProjectSetupConfig) {
  const intent = await checks.get(report.receipt.requestID)
  if (!intent) return refused(backend.workspaceProjectSetupIntentGate({ report, intent: null }))
  const gate = backend.workspaceProjectSetupIntentGate({ report, intent })
  if (gate.kind !== "proceed") return refused(gate)
  const timeGate = backend.workspaceProjectSetupReportTimeGate({
    startedAt: gate.startedAt,
    finishedAt: gate.finishedAt,
    createdAt: gate.createdAt,
    timeoutMs: gate.timeoutMs,
    now: Date.now(),
  })
  if (timeGate.kind !== "proceed") return refused(timeGate)
  await checks.verifyProjectSetupSource(intent, config.approval)
  return json(await checks.projectSetupReports.retain(report, intent, () => stillApproved(env, config)))
}

export async function retainProjectSetupReport(request: Request, checks: ConversationWorkspaceChecks, env: Env): Promise<Response> {
  const entry = entryGate(request, env)
  if ("response" in entry) return entry.response
  const config = entry.config
  const report = await readProjectSetupReportBody(request).catch(() => undefined)
  const reportGate = backend.workspaceProjectSetupReportGate({
    report: report ?? null,
    collectorID: config.collectorID,
    approvalSHA256: config.approvalSHA256,
  })
  if (!report || reportGate.kind !== "proceed") return refused(reportGate)
  try { return await retainProjectSetup(report, checks, env, config) }
  catch (error) {
    if (error instanceof WorkspaceProjectSetupIntakeError) {
      return refused(backend.workspaceProjectSetupRetainErrorPlan({ isIntakeError: true, status: error.status, code: error.code }))
    }
    return refused(backend.workspaceProjectSetupRetainErrorPlan({ isIntakeError: false, status: 0, code: "" }))
  }
}
