import { authenticateRequest, withSessionCookies, type AuthActor } from "./auth-session"
import { browserSessionContext, homeTenantConstraint, selectBrowserAgent } from "./browser-agent-access"
import { browserWorkBoundary } from "./browser-work-scope"
import type { Env } from "./env"
import { browserCreator } from "./recent-request-route"
import type { BrowserQuestionAccess } from "./questions"
import { isConversationInteractionRequest } from "./worker-routes"
import { WORKSPACE_PROJECT_SETUP_INTENT_PATH } from "./workspace-project-setup-report"

/** Handlers receive only the verified decisions they can use. No session secrets or forwarded authority headers. */
export interface ApiAccess {
  githubCI: boolean
  browser: boolean
  questions?: BrowserQuestionAccess
  creatorFor?: (conversation: string) => string
}
type Next = (access: ApiAccess) => Promise<Response>

function operatorOnly(url: URL) {
  const parts = url.pathname.split("/").filter(Boolean)
  return parts[0] === "api" && parts[1] === "conversations" && `/${parts.slice(3).join("/")}` === WORKSPACE_PROJECT_SETUP_INTENT_PATH
}

function restrictedInteraction(request: Request, url: URL) {
  return isConversationInteractionRequest(request, url) ||
    (request.method === "DELETE" && url.pathname.split("/").filter(Boolean).slice(3).join("/") === "workspace/automation")
}

function restrictions(request: Request, url: URL, actor: AuthActor) {
  if (operatorOnly(url) && (actor.kind !== "bearer" || actor.token !== "api")) {
    return Response.json({ error: "operator authorization required" }, { status: 403 })
  }
  if (actor.kind === "bearer" && actor.token === "mcp" && restrictedInteraction(request, url)) {
    return Response.json({ error: "unauthorized" }, { status: 401 })
  }
  return undefined
}

async function dispatch(request: Request, env: Env, url: URL, { actor, next }: { actor: AuthActor; next: Next }): Promise<Response> {
  const denied = restrictions(request, url, actor)
  if (denied) return denied
  // Account discovery and switching must still work when the previous selection is revoked.
  if (url.pathname === "/api/session" && request.method === "GET") return browserSessionContext(env, actor)
  if (url.pathname === "/api/session/agent") return selectBrowserAgent(request, env, actor)
  const questions = await browserWorkBoundary(request, env, url, actor)
  if (questions instanceof Response) return questions
  const creatorFor = actor.kind === "session" ? (key: string) => browserCreator(env, actor, key) : undefined
  return next({ githubCI: actor.kind === "session" || actor.token === "api", browser: actor.kind === "session", questions, creatorFor })
}

/** Only the main API enters here. Signed ingress and account bootstrap retain their own authentication. */
export async function withApiAccess(request: Request, env: Env, url: URL, next: Next): Promise<Response> {
  const auth = await authenticateRequest(request, env, { tenantID: homeTenantConstraint(url) })
  const response = auth.ok ? withSessionCookies(await dispatch(request, env, url, { actor: auth.actor, next }), auth.actor) : auth.response
  if (url.pathname === "/api/recent-requests") response.headers.set("cache-control", "private, no-store")
  return response
}
