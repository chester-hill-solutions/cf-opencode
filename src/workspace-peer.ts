import { bearerAuthorized } from "./control-auth"
import { readBoundedResponseBytes } from "./http-json"
import { MAX_WORKSPACE_REQUEST_BYTES } from "./workspace-file-limits"

const importPath = "/workspace/repository/import"
const bodyLimits = new Map([
  [importPath, 8192], ["/workspace-head", MAX_WORKSPACE_REQUEST_BYTES], ["/workspace-file", MAX_WORKSPACE_REQUEST_BYTES],
  ["/workspace-edit", MAX_WORKSPACE_REQUEST_BYTES], ["/workspace-inspect", MAX_WORKSPACE_REQUEST_BYTES],
])
type PeerFetch = (request: Request) => Promise<Response>

function loopbackOrigin(origin: string): boolean {
  const match = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/?$/.exec(origin)
  return !!match && Number(match[1]) > 0 && Number(match[1]) <= 65535
}

/** Host-only transport for a selected workspace. Callers obtain file grants in the OpenCode plugin. */
export async function forwardPrivateWorkspaceRequest(request: Request, origin: string, peer: string, send: PeerFetch = fetch) {
  const url = new URL(request.url)
  const limit = bodyLimits.get(url.pathname)
  if (request.method !== "POST" || url.search || !limit) {
    return new Response(null, { status: 404 })
  }
  if (url.pathname === importPath && !bearerAuthorized(request.headers.get("authorization"), peer)) {
    return new Response(null, { status: 401 })
  }
  if (!peer || !loopbackOrigin(origin)) {
    return new Response(null, { status: 503 })
  }
  let body
  try { body = await readBoundedResponseBytes(new Response(request.body, { headers: request.headers }), limit, 5000) }
  catch { return new Response(null, { status: 413 }) }
  return send(new Request(new URL(url.pathname, origin).href, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${peer}` },
    body: new Uint8Array(body), redirect: "manual", signal: request.signal,
  }))
}
