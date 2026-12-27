import { workspaceProjectSetupIngressBackend as backend } from "./blood/api-workspace-project-setup-ingress"
import { reply } from "./workspace-collector-reply"
import type { Env } from "./env"
import { bearerAuthorized } from "./control-auth"
import { readWorkspaceCheckBytes } from "./conversation/workspace-checks"
import { forwardWorkspaceSetupReport } from "./workspace-setup-report-forward"
import { workspaceProjectSetupConfig } from "./workspace-project-setup-policy"
import { parseWorkspaceProjectSetupReport, workspaceProjectSetupReportSHA256,
  WORKSPACE_PROJECT_SETUP_REPORT_MAX_BYTES } from "./workspace-project-setup-report"

export async function readProjectSetupReportBody(request: Request) {
  const bytes = await readWorkspaceCheckBytes(request.body, WORKSPACE_PROJECT_SETUP_REPORT_MAX_BYTES)
  return parseWorkspaceProjectSetupReport(JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes)))
}

function access(request: Request, env: Env) {
  const token = env.CHECK_COLLECTOR_TOKEN
  const authorized = !!token && bearerAuthorized(request.headers.get("authorization") ?? "", token)
  return backend.projectSetupIngressAccess(authorized, authorized ? request.method : "")
}

async function reportProjectSetup(request: Request, env: Env, rawKey: string): Promise<Response> {
  const denial = access(request, env)
  if (denial) return reply(denial)
  const config = workspaceProjectSetupConfig(env)
  const key = backend.projectSetupIngressKey(!!config, rawKey)
  if (typeof key !== "string") return reply(key)
  const report = await readProjectSetupReportBody(request).catch(() => undefined)
  if (!report) return reply(backend.projectSetupIngressReport(false))
  const collector = report.collectorID === config?.collectorID
  const plan = backend.projectSetupIngressReport(true, collector, collector && report.receipt.approvalSHA256 === config?.approvalSHA256)
  if ("kind" in plan) return reply(plan)
  try {
    return await forwardWorkspaceSetupReport(env, key, {
      path: plan.path, body: report, requestID: report.receipt.requestID,
      reportSHA256: workspaceProjectSetupReportSHA256(report), mismatch: plan.mismatch,
    })
  } catch { return reply(backend.projectSetupIngressUnavailable()) }
}

export function workspaceProjectSetupReportIngress(request: Request, env: Env, pathname: string): Promise<Response> | undefined {
  const key = backend.projectSetupIngressRoute(pathname)
  return key ? reportProjectSetup(request, env, key) : undefined
}
