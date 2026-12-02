import { bearerAuthorized } from "../src/control-auth"
import { readBoundedResponseBytes } from "../src/http-json"

export interface StandaloneToolCall {
  sessionID: string
  messageID: string
  callID: string
}

interface SessionRoutes {
  conversationID: string
  apiToken: string
  toolPeer: string
  message(input: unknown): Promise<Response>
  activeToolOwner(call: StandaloneToolCall): Promise<{ operationID: string } | undefined>
}

function conversationPath(pathname: string, id: string): boolean {
  const match = /^\/api\/conversations\/([^/]+)\/messages$/.exec(pathname)
  const encoded = match?.[1]
  if (encoded === undefined) return false
  try { return decodeURIComponent(encoded) === id } catch { return false }
}

async function readBody(request: Request, maxBytes: number): Promise<unknown> {
  let bytes: Uint8Array
  try { bytes = await readBoundedResponseBytes(new Response(request.body, { headers: request.headers }), maxBytes, 5000) }
  catch { return Response.json({ error: "could not read request within the allowed limits" }, { status: 413 }) }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) }
  catch { return Response.json({ error: "invalid json" }, { status: 400 }) }
}

function validToolCall(input: unknown): input is StandaloneToolCall {
  if (!input || typeof input !== "object" || Object.keys(input).sort().join(",") !== "callID,messageID,sessionID") return false
  return Object.values(input).every(value => typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,256}$/.test(value))
}

async function resolveOwner(host: SessionRoutes, body: unknown): Promise<Response> {
  if (!validToolCall(body)) return new Response(null, { status: 400 })
  const owner = await host.activeToolOwner(body)
  if (!owner) return new Response(null, { status: 403 })
  return Response.json({ operationID: owner.operationID }, { headers: { "cache-control": "no-store" } })
}

/** The plugin peer may resolve the current tool operation. Only the developer token may admit a message. */
export function standaloneSessionRoutes(host: SessionRoutes): (request: Request) => Promise<Response> {
  if (!host.apiToken || !host.toolPeer || host.apiToken === host.toolPeer) throw new Error("Standalone session credentials must be distinct")
  return async request => {
    const url = new URL(request.url)
    if (request.method !== "POST") return new Response(null, { status: 404 })
    const toolLookup = url.pathname === "/private/session/tool-owner" && !url.search
    if (!toolLookup && !conversationPath(url.pathname, host.conversationID)) return new Response(null, { status: 404 })
    if (!bearerAuthorized(request.headers.get("authorization"), toolLookup ? host.toolPeer : host.apiToken)) {
      return new Response(null, { status: 401 })
    }
    const body = await readBody(request, toolLookup ? 2048 : 1024 * 1024)
    if (body instanceof Response) return body
    return toolLookup ? resolveOwner(host, body) : host.message(body)
  }
}
