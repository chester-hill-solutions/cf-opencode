import { teamStore } from "./workspace-team-store"
import type { Env } from "./env"
import { AUTH_BINDING_PREFIX, parseAuthBinding } from "./auth-session"
import { accessResponse, grantStoreRoute } from "./agent-access-grant"
import { accessStore, ChoiceStep, type ChoiceFailure } from "./blood/api-agent-access-store"

export interface AgentChoice {
  userID: string | null
  agentScope: string
  grantRevision: string | null
}

const prefix = "/agent-access/"
const initial: AgentChoice = { userID: null, agentScope: "initial", grantRevision: null }
export const choiceURL = (sessionID: string) => "https://settings" + prefix + "session/" + encodeURIComponent(sessionID)

function failure(code: ChoiceFailure) {
  const { body, status } = accessStore.failure(code)
  return body === null ? new Response(null, { status }) : accessResponse(body, status)
}

/** The Settings fetch queue serializes this compare-and-set with sign-out and other tabs. */
async function choiceRoute(request: Request, ctx: DurableObjectState, sessionID: string) {
  const key = "agent-choice:" + sessionID
  const stored = await ctx.storage.get<AgentChoice>(key)
  const step = accessStore.current(request.method, stored)
  const current = stored ?? initial
  if (step === ChoiceStep.Read) return accessResponse(current)
  if (step !== ChoiceStep.Parse) return failure(step)
  const choice = await request.json<AgentChoice>()
  const compare = accessStore.compare(choice, current)
  if (compare !== ChoiceStep.Binding) return failure(compare)
  const binding = parseAuthBinding(await ctx.storage.get(AUTH_BINDING_PREFIX + sessionID))
  const bound = accessStore.bound(binding, sessionID, choice.userID, ctx.id.name)
  if (bound !== ChoiceStep.Write) return failure(bound)
  const agentScope = crypto.randomUUID()
  await ctx.storage.put(key, { ...choice, agentScope })
  return accessResponse({ agentScope })
}

export async function agentAccessStore(request: Request, ctx: DurableObjectState, env: Env) {
  const db = env.TENANCY
  const path = new URL(request.url).pathname.slice(prefix.length)
  const { route, sessionID } = accessStore.route(path)
  if (route === ChoiceStep.Team) return teamStore(request, ctx, env)
  if (route === ChoiceStep.Forbidden) return failure(route)
  const step = accessStore.authorize(route, ctx.id.name, !!db)
  if (step === ChoiceStep.Grant && db) return grantStoreRoute(request, ctx.storage, db)
  if (step === ChoiceStep.Session) return choiceRoute(request, ctx, sessionID)
  return failure(ChoiceStep.Forbidden)
}
