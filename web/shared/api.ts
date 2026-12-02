export const TOKEN_KEY = "cfopencode.token"

export function readToken(): string {
  try {
    return localStorage.getItem(TOKEN_KEY) ?? ""
  } catch {
    return ""
  }
}

export function rememberToken(token: string): boolean {
  try {
    localStorage.setItem(TOKEN_KEY, token)
    return true
  } catch {
    return false
  }
}

type ApiOptions = { method?: string; body?: unknown; signal?: AbortSignal; headers?: Headers }

export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly details?: unknown) { super(message) }
}

function requestOptions(token: string, init?: ApiOptions): RequestInit {
  const { method, body, signal } = init ?? {}
  const headers = new Headers(init?.headers)
  headers.set("authorization", "Bearer " + token)
  if (body !== undefined) headers.set("content-type", "application/json")
  return {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: signal ?? AbortSignal.timeout(60000),
    cache: "no-store",
  }
}

async function responseError(response: Response): Promise<ApiError> {
  if (response.status === 401) {
    return new ApiError(401, "The API token was rejected. Check the token and try again.")
  }
  const payload: unknown = await response.json().catch(() => null)
  const detail = payload && typeof payload === "object" && "error" in payload ? payload.error : null
  return new ApiError(response.status, typeof detail === "string" ? detail : `Request failed (${response.status}). Try again.`, payload)
}

export async function apiResponse(token: string, path: string, init?: ApiOptions): Promise<Response> {
  let response: Response
  try {
    response = await fetch(path, requestOptions(token, init))
  } catch (cause) {
    if (init?.signal?.aborted) throw cause
    throw new Error("Couldn’t reach Aboiteau. Check your connection and try again.")
  }
  if (!response.ok) throw await responseError(response)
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
