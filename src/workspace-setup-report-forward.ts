import { workspaceOfflineSetupReportsBackend as backend } from "./blood/api-workspace-offline-setup-reports"
import type { Env } from "./env"
import { parseWorkspaceOfflineSetupReportAck } from "./workspace-offline-setup-report"

const plan = backend.workspaceSetupReportForwardPlan()

export async function forwardWorkspaceSetupReport(env: Env, key: string, input: {
  path: string; body: unknown; requestID: string; reportSHA256: string; mismatch: string
}): Promise<Response> {
  const result = await env.CONVERSATION.getByName(key).fetch(`${plan.origin}${input.path}`, {
    method: plan.method,
    headers: { [plan.keyHeader]: key, "content-type": plan.contentType },
    body: JSON.stringify(input.body),
  })
  if (!backend.workspaceSetupReportReadAck(result.ok)) return result
  const ack = parseWorkspaceOfflineSetupReportAck(await result.json())
  const status = backend.workspaceSetupReportAckStatus(ack, input)
  return Response.json(status === 200 ? ack : { error: input.mismatch }, {
    status, headers: { "cache-control": plan.cacheControl },
  })
}
