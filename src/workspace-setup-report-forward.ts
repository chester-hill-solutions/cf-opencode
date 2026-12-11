import type { Env } from "./env"
import { parseWorkspaceOfflineSetupReportAck } from "./workspace-offline-setup-report"

export async function forwardWorkspaceSetupReport(env: Env, key: string, input: {
  path: string; body: unknown; requestID: string; reportSHA256: string; mismatch: string
}): Promise<Response> {
  const result = await env.CONVERSATION.getByName(key).fetch(`https://conversation${input.path}`, {
    method: "POST", headers: { "x-conversation-key": key, "content-type": "application/json" }, body: JSON.stringify(input.body),
  })
  if (!result.ok) return result
  const ack = parseWorkspaceOfflineSetupReportAck(await result.json())
  const headers = { "cache-control": "no-store" }
  if (ack.requestID !== input.requestID || ack.reportSHA256 !== input.reportSHA256) return Response.json({ error: input.mismatch }, { status: 503, headers })
  return Response.json(ack, { headers })
}
