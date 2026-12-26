import { createHmac } from "node:crypto"
import { authenticateRequest, type AuthActor } from "./auth-session"
import type { Env } from "./env"
import { forgetCandidates, listCandidates } from "./recent-request-index"
import { fingerprintReference, recentRequests, type RecentRequests } from "./recent-requests"
import { parseConversationKey, type AgentRef } from "./tenancy"
import { conversationStub, settingsDo } from "./worker-routes"
import { authorizeWorkspace, can, type AuthorizedWorkspace } from "./workspace-authorization"

type Browser = Extract<AuthActor, { kind: "session" }>
type Access = { actor: Browser; workspace: AuthorizedWorkspace }
const headers = { "cache-control": "private, no-store" }

function scopedCreator(env: Env, userID: string, agent: AgentRef) {
  if (!env.BETTER_AUTH_SECRET) throw new Error("Missing browser identity configuration")
  return createHmac("sha256", env.BETTER_AUTH_SECRET)
    .update(JSON.stringify(["browser-request-creator-v1", agent.tenantID, agent.agentID, userID])).digest("hex")
}

/** The Worker has already verified this conversation against the selected agent. */
export function browserCreator(env: Env, actor: Browser, conversation: string) {
  const agent = parseConversationKey(conversation)
  if (!agent) throw new Error("Missing browser conversation scope")
  return scopedCreator(env, actor.userID, agent)
}

async function stillAuthorized(request: Request, env: Env, { actor, workspace }: Access) {
  const auth = await authenticateRequest(request, env)
  if (!auth.ok || auth.actor.kind !== "session" || auth.actor.userID !== actor.userID || auth.actor.sessionID !== actor.sessionID) return false
  const fresh = await authorizeWorkspace(request, env, auth.actor)
  return !(fresh instanceof Response) && can(fresh, "work.use") && fresh.agentScope === workspace.agentScope &&
    fresh.agent.agentID === workspace.agent.agentID && fresh.agent.tenantID === workspace.agent.tenantID
}

async function verifyGroup(env: Env, creator: string, [conversation, fingerprints]: [string, string[]]) {
  const res = await conversationStub(env, conversation).fetch("https://conversation/recent-requests", {
    method: "POST", body: JSON.stringify({ creator, fingerprints }),
  })
  if (res.status !== 200) throw new Error("Request history unavailable")
  const [body, references] = await Promise.all([
    res.json(), Promise.all(fingerprints.map(hash => fingerprintReference(conversation, hash))),
  ])
  const page = recentRequests.parse(body)
  const expected = new Set(references)
  if (page.limited || !page.requests.every(row => expected.delete(row.reference))) throw new Error("Invalid request history")
  return page.requests
}

async function verifiedHistory(env: Env, creator: string, agent: AgentRef): Promise<RecentRequests> {
  const { candidates, limited } = await listCandidates(env, agent, creator)
  const groups = new Map<string, string[]>()
  for (const { conversation, fingerprint } of candidates) {
    const keys = groups.get(conversation) ?? []
    keys.push(fingerprint)
    groups.set(conversation, keys)
  }
  const requests: RecentRequests["requests"] = []
  const pages = [...groups]
  // Keep room for other Worker subrequests. Any failed group rejects the entire list.
  const batches = Array.from({ length: Math.ceil(pages.length / 4) }, (_, i) => pages.slice(i * 4, i * 4 + 4))
  await batches.reduce(async (previous, batch) => {
    await previous
    const rows = await Promise.all(batch.map(group => verifyGroup(env, creator, group)))
    requests.push(...rows.flat())
  }, Promise.resolve())
  requests.sort((a, b) => b.acceptedAt.localeCompare(a.acceptedAt))
  if (new Set(requests.map(row => row.reference)).size !== requests.length) throw new Error("Ambiguous request history")
  return { requests, limited }
}

export async function recentRequestRoute(request: Request, env: Env, access: Access) {
  if (new URL(request.url).search) return Response.json({ error: "This list takes no parameters." }, { status: 400, headers })
  const { agent } = access.workspace
  const history = await verifiedHistory(env, scopedCreator(env, access.actor.userID, agent), agent)
  if (!await stillAuthorized(request, env, access)) return Response.json({ error: "workspace access denied" }, { status: 403, headers })
  return Response.json(history, { headers })
}

export async function removeConversationIndexes(env: Env, key: string, deleted: Response) {
  try { await forgetCandidates(env, key) }
  catch { return Response.json({ error: "Conversation deleted. Request index cleanup unavailable." }, { status: 503, headers }) }
  await settingsDo(env, "/conversations/delete", { key }).catch(() => undefined)
  return deleted
}
