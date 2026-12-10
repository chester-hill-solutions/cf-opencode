/**
 * The API client the web pages share.
 *
 * The web surface authorizes with the browser session cookie (see
 * session.ts); a non-empty token is kept only for bearer callers such as the
 * CLI and MCP, which share this module's request shaping. Web pages pass "".
 */
import { refreshSession, SessionError, sessionFetch } from "./session"

type ApiOptions = { method?: string; body?: unknown; signal?: AbortSignal; headers?: Headers }

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly details?: unknown,
  ) {
    super(message)
    this.name = "ApiError"
  }
}

function requestOptions(init?: ApiOptions): RequestInit {
  const { method, body, signal } = init ?? {}
  const headers = new Headers(init?.headers)
  if (body !== undefined) headers.set("content-type", "application/json")
  return {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: signal ?? AbortSignal.timeout(60000),
    cache: "no-store",
  }
}

/** Bearer requests keep the CLI/MCP path unchanged. */
function bearerOptions(token: string, init?: ApiOptions): RequestInit {
  const options = requestOptions(init)
  const headers = new Headers(options.headers)
  headers.set("authorization", "Bearer " + token)
  return { ...options, headers }
}

async function responseError(response: Response, bearer: boolean): Promise<ApiError> {
  if (response.status === 401) {
    return new ApiError(
      401,
      bearer
        ? "The API token was rejected. Check the token and try again."
        : "Your session expired. Sign in again.",
    )
  }
  const payload: unknown = await response.json().catch(() => null)
  const detail = payload && typeof payload === "object" && "error" in payload ? payload.error : null
  return new ApiError(
    response.status,
    typeof detail === "string" ? detail : `Request failed (${response.status}). Try again.`,
    payload,
  )
}

export async function apiResponse(token: string, path: string, init?: ApiOptions): Promise<Response> {
  const credential = token.trim()
  let response: Response
  try {
    response = credential
      ? await fetch(path, bearerOptions(credential, init))
      : await sessionFetch(path, requestOptions(init))
  } catch (cause) {
    if (init?.signal?.aborted) throw cause
    if (cause instanceof SessionError) throw new ApiError(cause.status, cause.message)
    throw new Error("Couldn’t reach Aboiteau. Check your connection and try again.")
  }
  if (!response.ok) {
    // The API is the authority on the session: a 401 demotes the shared state.
    if (response.status === 401 && !credential) void refreshSession(true)
    throw await responseError(response, credential !== "")
  }
  return response
}

export async function api<T>(token: string, path: string, init?: ApiOptions): Promise<T> {
  const response = await apiResponse(token, path, init)
  const payload: unknown = await response.json().catch(() => null)
  if (payload === null) throw new Error("The server returned an unreadable response. Try again.")
  return payload as T
}

export async function apiBlob(token: string, path: string, signal: AbortSignal): Promise<Blob> {
  const response = await apiResponse(token, path, { signal })
  if (response.headers.get("content-type") !== "application/octet-stream") throw new Error("The server did not return a patch file.")
  return response.blob()
}

export async function apiAck(token: string, path: string, body: unknown): Promise<void> {
  const response = await apiResponse(token, path, { body })
  if (response.status !== 204) throw new Error("The server returned no answer acknowledgement.")
}