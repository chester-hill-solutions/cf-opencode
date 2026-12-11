import type { Env } from "./env"
import { bearerAuthorized } from "./control-auth"
import { readWorkspaceCheckBytes } from "./conversation/workspace-checks"
import { forwardWorkspaceSetupReport } from "./workspace-setup-report-forward"
import { workspaceProjectSetupConfig } from "./workspace-project-setup-policy"
import { parseWorkspaceProjectSetupReport, workspaceProjectSetupReportSHA256,
  WORKSPACE_PROJECT_SETUP_REPORT_ACTOR_PATH, WORKSPACE_PROJECT_SETUP_REPORT_MAX_BYTES, WORKSPACE_PROJECT_SETUP_REPORTS_SEGMENT } from "./workspace-project-setup-report"

const route = new RegExp(`^/api/check-collector/conversations/([^/]+)/${WORKSPACE_PROJECT_SETUP_REPORTS_SEGMENT}$`)
const keyPattern = /^[A-Za-z0-9:.\\_-]{1,256}$/
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { "cache-control": "no-store" } })

function readKey(raw: string): string | undefined {
  try {
    const key = decodeURIComponent(raw)
    return keyPattern.test(key) ? key : undefined
  } catch { return undefined }
}

export async function readProjectSetupReportBody(request: Request) {
  const bytes = await readWorkspaceCheckBytes(request.body, WORKSPACE_PROJECT_SETUP_REPORT_MAX_BYTES)
  return parseWorkspaceProjectSetupReport(JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes)))
}

async function reportProjectSetup(request: Request, env: Env, rawKey: string): Promise<Response> {
  const token = env.CHECK_COLLECTOR_TOKEN
  if (!token || !bearerAuthorized(request.headers.get("authorization") ?? "", token)) return json({ error: "unauthorized" }, 401)
  if (request.method !== "POST") return new Response("method not allowed", { status: 405, headers: { allow: "POST" } })
  const config = workspaceProjectSetupConfig(env)
  if (!config) return json({ error: "project setup reporting is not configured" }, 503)
  const key = readKey(rawKey)
  if (!key) return json({ error: "invalid conversation key" }, 400)
  const report = await readProjectSetupReportBody(request).catch(() => undefined)
  if (!report) return json({ error: "invalid project setup report" }, 400)
  if (report.collectorID !== config.collectorID || report.receipt.approvalSHA256 !== config.approvalSHA256) return json({ error: "project setup approval mismatch" }, 403)
  return forwardReport(env, key, report)
}

async function forwardReport(env: Env, key: string, report: Awaited<ReturnType<typeof readProjectSetupReportBody>>): Promise<Response> {
  try {
    return await forwardWorkspaceSetupReport(env, key, {
      path: WORKSPACE_PROJECT_SETUP_REPORT_ACTOR_PATH, body: report, requestID: report.receipt.requestID,
      reportSHA256: workspaceProjectSetupReportSHA256(report), mismatch: "project setup acknowledgement unavailable",
    })
  } catch { return json({ error: "project setup report unavailable" }, 503) }
}

export function workspaceProjectSetupReportIngress(request: Request, env: Env, pathname: string): Promise<Response> | undefined {
  const key = route.exec(pathname)?.[1]
  return key ? reportProjectSetup(request, env, key) : undefined
}
