/**
 * Shared HTTP shapes for the operator API.
 *
 * These were copied across the agents and credentials routers; keeping one
 * implementation is what stops `{ error, code }` and the auth refusals drifting
 * apart between resources.
 */
import { bearerAuthorized } from "./control-auth"

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function jsonError(error: string, code: string, status: number): Response {
  return Response.json({ error, code }, { status })
}

export function methodNotAllowed(allow: string): Response {
  return Response.json({ error: "method not allowed" }, { status: 405, headers: { allow } })
}

export async function readJsonObject(request: Request): Promise<Record<string, unknown> | Response> {
  try {
    const body: unknown = await request.json()
    return isRecord(body) ? body : jsonError("body must be an object", "INVALID_BODY", 400)
  } catch {
    return jsonError("invalid json", "INVALID_BODY", 400)
  }
}

/** Operator bearer policy shared by every `/api` resource route. */
export function operatorAuthorize(request: Request, token: string | undefined): Response | undefined {
  if (!token) return Response.json({ error: "API_TOKEN is not configured" }, { status: 503 })
  return bearerAuthorized(request.headers.get("authorization") ?? "", token)
    ? undefined
    : Response.json({ error: "unauthorized" }, { status: 401 })
}
