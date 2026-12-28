import type { WorkspaceCheckCollectorReplyJson as ReplyPlan } from "./blood/api-workspace-check-collector"

export function reply(plan: ReplyPlan): Response {
  if (plan.kind === "text") return new Response(plan.body, { status: plan.status, headers: plan.allow ? { allow: plan.allow } : {} })
  return Response.json(JSON.parse(plan.body) as unknown, { status: plan.status, headers: { "cache-control": plan.cacheControl } })
}
