import { workspaceFileToolsBackend as backend } from "./blood/api-workspace-file-tools"
import { bearerAuthorized } from "./control-auth"
import { readBoundedResponseBytes } from "./http-json"
import { MAX_WORKSPACE_REQUEST_BYTES } from "./workspace-file-limits"

type PeerFetch = (request: Request) => Promise<Response>

/** Host-only transport for a selected workspace. Callers obtain file grants in the OpenCode plugin. */
export async function forwardPrivateWorkspaceRequest(request: Request, origin: string, peer: string, send: PeerFetch = fetch) {
  const url = new URL(request.url)
  const plan = backend.workspacePeerPlan({
    method: request.method, path: url.pathname, query: Boolean(url.search),
    origin, configured: Boolean(peer), fileLimit: MAX_WORKSPACE_REQUEST_BYTES,
  })
  if (plan.authFailure && !bearerAuthorized(request.headers.get("authorization"), peer)) {
    return new Response(null, { status: plan.authFailure })
  }
  if (plan.status) return new Response(null, { status: plan.status })
  let body
  try { body = await readBoundedResponseBytes(new Response(request.body, { headers: request.headers }), plan.limit, plan.timeout) }
  catch { return new Response(null, { status: plan.bodyFailure }) }
  return send(new Request(new URL(url.pathname, origin).href, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${peer}` },
    body: new Uint8Array(body), redirect: "manual", signal: request.signal,
  }))
}
