import { z } from "zod"
import { sha256Hex } from "./control-auth"
import type { Env } from "./env"
import { objectiveDecisionPacket } from "./objective-acceptance"
import { issue, objectiveHeaders as headers, type StoredObjective } from "./objective-admission"
import { currentOwner, dispatch, eligibility, inspect, reconcile, type ObjectiveContext } from "./objective-dispatch"
import { objectiveDispatch, objectiveReview } from "./objective-execution"
import { objectiveID, objectiveWrite } from "./objective-record"
import { enforceRateLimit } from "./rate-limit"
import type { AgentRef } from "./tenancy"
import { agentSettingsName } from "./vault"

const stale = () => issue(409, "Review the latest completed, settled response for this exact goal revision.")
const denied = () => issue(403, "Current workspace owner required.")

async function view(ctx: ObjectiveContext, response: Response) {
  if (!response.ok) return response
  const saved = await response.json<StoredObjective>()
  const { record, link } = saved
  const [details, eligible, decision] = await Promise.all([
    link && inspect(ctx, saved, link), eligibility(ctx, saved).catch(() => "unavailable"), link ? undefined : objectiveDecisionPacket(record),
  ])
  if (details instanceof Response) return details
  const execution = details?.execution ?? null
  const availability = typeof eligible === "string" ? eligible : "ready"
  return Response.json({ ...record, decision, availability, execution }, { status: response.status, headers })
}

async function review(ctx: ObjectiveContext, saved: StoredObjective, ownerHash: string) {
  const parsed = objectiveReview.safeParse(await ctx.request.json().catch(() => null))
  if (!parsed.success) return issue(422, "Provide a decision and rationale for the reviewed response.")
  if (!saved.link) return stale()
  const details = await inspect(ctx, saved, saved.link)
  if (details instanceof Response) return details
  const { execution, result } = details
  const review = parsed.data
  if (!result || !execution.current || execution.settlement !== "settled" || result.turnID !== review.turnID ||
      result.replySHA256 !== review.replySHA256 || result.objectiveRevision !== review.expectedRevision) return stale()
  return view(ctx, await ctx.store({ review, ownerHash }))
}

async function action(ctx: ObjectiveContext, path: string) {
  const ownerHash = await currentOwner(ctx)
  if (!ownerHash) return denied()
  const saved = await ctx.store()
  if (!saved.ok) return saved
  const value = await saved.json<StoredObjective>()
  if (value.link && value.link.ownerHash !== ownerHash) return denied()
  if (path === "review") return review(ctx, value, ownerHash)
  return operation(ctx, path, value, ownerHash)
}

async function operation(ctx: ObjectiveContext, path: string, value: StoredObjective, ownerHash: string) {
  if (path === "settle") {
    const body = z.strictObject({ schemaVersion: z.literal(1), turnID: z.string() }).safeParse(await ctx.request.json().catch(() => null))
    if (!body.success) return issue(422, "Specify the original Work turn.")
    return view(ctx, await reconcile(ctx, value, body.data.turnID))
  }
  if (path === "result") {
    if (!value.link) return stale()
    const details = await inspect(ctx, value, value.link)
    if (details instanceof Response) return details
    return details.result ? Response.json(details.result, { headers }) : stale()
  }
  const limited = await enforceRateLimit(ctx.env.API_RATE_LIMIT, ctx.request, "messages", { kind: "session", userID: ctx.userID })
  if (limited) return limited
  const input = objectiveDispatch.safeParse(await ctx.request.json().catch(() => null))
  if (!input.success) return issue(422, "Confirm a saved revision and the one-response profile.")
  return view(ctx, await dispatch(ctx, value, input.data, ownerHash))
}

async function execute(ctx: ObjectiveContext, path?: string) {
  const { request } = ctx
  if (path) {
    if (request.method !== (path === "result" ? "GET" : "POST")) return issue(405, "Unsupported goal operation.")
    return action(ctx, path)
  }
  if (request.method === "GET") return view(ctx, await ctx.store())
  if (request.method !== "PUT") return issue(405, "Use GET or PUT.")
  const write = objectiveWrite.safeParse(await request.json().catch(() => null))
  if (!write.success) return issue(422, "Check the objective version, work order, budget and open decisions.")
  return view(ctx, await ctx.store(undefined, write.data, await currentOwner(ctx)))
}

/** Only a verified, explicitly selected workspace can call this adapter.
 * Neither authority nor the order sent to the model comes from the dispatch body. */
export async function objectiveRoute(request: Request, env: Env, agent: AgentRef, { userID, owner }: Pick<ObjectiveContext, "userID" | "owner">) {
  const url = new URL(request.url)
  const match = /^\/api\/objectives\/([^/]+)(?:\/(dispatch|result|review|settle))?$/.exec(url.pathname)
  const id = objectiveID.safeParse(match?.[1])
  if (!id.success || url.search) return issue(400, "Use one objective UUID without a query.")
  const { tenantID, agentID } = agent
  const subject = await sha256Hex(JSON.stringify(["objective-owner-v1", tenantID, agentID, userID]))
  const settings = env.SETTINGS.getByName(agentSettingsName(agent))
  const store = (action?: object, write?: object, writerHash?: string) => settings.fetch("https://settings/agent-objectives", {
    method: "POST", body: JSON.stringify({ objectiveID: id.data, tenantID, agentID, subject, write, action, writerHash }),
  })
  return execute({ request, env, agent, userID, owner, store }, match?.[2])
    .catch(() => issue(503, "Goal status unavailable. Refresh the goal before retrying."))
}
