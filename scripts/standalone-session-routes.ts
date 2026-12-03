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
  startNativeWriter?(input: { revisionID: string; call: StandaloneToolCall }): Promise<unknown>
  waitNativeWriter?(input: { requestID: string; sessionID: string; call: StandaloneToolCall }): Promise<unknown>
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

function inputRecord(body: unknown): Record<string, unknown> | undefined {
  return body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : undefined
}

async function nativeStartRequest(host: SessionRoutes, input: Record<string, unknown>): Promise<Response> {
  const call = validToolCall(input.call) ? input.call : undefined
  if (!host.startNativeWriter || Object.keys(input).sort().join(",") !== "call,revisionID" || !call ||
    typeof input.revisionID !== "string") return new Response(null, { status: 404 })
  try {
    return Response.json(await host.startNativeWriter({ revisionID: input.revisionID, call }),
      { headers: { "cache-control": "no-store" } })
  } catch {
    return Response.json({ ok: false, error: "native writer request was refused" }, { status: 409 })
  }
}

async function nativeResultRequest(host: SessionRoutes, input: Record<string, unknown>): Promise<Response> {
  const call = validToolCall(input.call) ? input.call : undefined
  if (!host.waitNativeWriter || Object.keys(input).sort().join(",") !== "call,requestID,sessionID" || !call ||
    typeof input.requestID !== "string" || typeof input.sessionID !== "string") return new Response(null, { status: 404 })
  try {
    return Response.json(await host.waitNativeWriter({ requestID: input.requestID, sessionID: input.sessionID, call }),
      { headers: { "cache-control": "no-store" } })
  } catch {
    return Response.json({ ok: false, error: "native writer request was refused" }, { status: 409 })
  }
}

async function nativeWriterRequest(host: SessionRoutes, path: string, body: unknown): Promise<Response> {
  const input = inputRecord(body)
  if (!input) return new Response(null, { status: 400 })
  if (path === "/private/session/native-writer/start") return nativeStartRequest(host, input)
  if (path === "/private/session/native-writer/result") return nativeResultRequest(host, input)
  return new Response(null, { status: 404 })
}

type RouteKind = "tool-owner" | "native-start" | "native-result" | "message" | "unknown"

function routeKind(pathname: string, search: string, conversationID: string): RouteKind {
  if (pathname === "/private/session/tool-owner") return search ? "unknown" : "tool-owner"
  if (pathname === "/private/session/native-writer/start") return search ? "unknown" : "native-start"
  if (pathname === "/private/session/native-writer/result") return search ? "unknown" : "native-result"
  return conversationPath(pathname, conversationID) ? "message" : "unknown"
}

async function handleRoute(host: SessionRoutes, request: Request): Promise<Response> {
  const url = new URL(request.url)
  if (request.method !== "POST") return new Response(null, { status: 404 })
  const kind = routeKind(url.pathname, url.search, host.conversationID)
  if (kind === "unknown") return new Response(null, { status: 404 })
  const privateTool = kind !== "message"
  const expected = privateTool ? host.toolPeer : host.apiToken
  if (!bearerAuthorized(request.headers.get("authorization"), expected)) return new Response(null, { status: 401 })
  const body = await readBody(request, privateTool ? 2048 : 1024 * 1024)
  if (body instanceof Response) return body
  if (kind === "tool-owner") return resolveOwner(host, body)
  if (kind === "native-start" || kind === "native-result") return nativeWriterRequest(host, url.pathname, body)
  return host.message(body)
}

/** The plugin peer may resolve the current tool operation. Only the developer token may admit a message. */
export function standaloneSessionRoutes(host: SessionRoutes): (request: Request) => Promise<Response> {
  if (!host.apiToken || !host.toolPeer || host.apiToken === host.toolPeer) throw new Error("Standalone session credentials must be distinct")
  return request => handleRoute(host, request)
}
