import {
  WORK_REPLY_QUALIFICATION_KEY,
  WORK_REPLY_QUALIFICATION_ORIGIN,
  WORK_REPLY_QUALIFICATION_PATH,
} from "./route"

export type FixtureAction = "inspect" | "restart" | "expire"

type ClientResponse = { status: number; data: Record<string, unknown>; cursor: number | null }
type ApiOptions = { method?: string; body?: object; timeoutMs?: number }
type FetchRequest = (url: URL, options: RequestInit) => Promise<Response>

const DEFAULT_TIMEOUT_MS = 10_000
const MAX_TIMEOUT_MS = 30_000
const USER_AGENT = "Codex Work Reply Rehearsal/1.0"

function requestTimeout(timeoutMs: number | undefined): AbortSignal {
  const requested = timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (!Number.isFinite(requested) || requested <= 0) throw new RangeError("timeoutMs must be positive")
  return AbortSignal.timeout(Math.min(Math.floor(requested), MAX_TIMEOUT_MS))
}

function safeApiUrl(path: string): URL {
  if (!path.startsWith("/api/") || path.startsWith("//") || path.includes("\\")) {
    throw new TypeError("api path must be a local /api/ path")
  }
  let decoded: string
  try {
    decoded = decodeURIComponent(path)
  } catch {
    throw new TypeError("api path is invalid")
  }
  if (decoded.split(/[/?#]/).includes("..")) throw new TypeError("api path traversal is not allowed")
  const url = new URL(path, WORK_REPLY_QUALIFICATION_ORIGIN)
  if (url.origin !== WORK_REPLY_QUALIFICATION_ORIGIN || !url.pathname.startsWith("/api/")) {
    throw new TypeError("api path must remain on the qualification origin")
  }
  return url
}

async function responseData(response: Response): Promise<Record<string, unknown>> {
  let data: Record<string, unknown> = {}
  if (response.status !== 204) {
    try {
      const value: unknown = await response.json()
      if (value && typeof value === "object" && !Array.isArray(value)) data = value as Record<string, unknown>
    } catch {
      // Upstream HTML and malformed error responses are represented without echoing their contents.
    }
  }
  return data
}

function validCursor(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null
}

function headerCursor(response: Response): number | null {
  const headerValue = response.headers.get("x-aboiteau-reply-cursor")
  return headerValue && /^[1-9]\d*$/.test(headerValue) && Number.isSafeInteger(Number(headerValue))
    ? Number(headerValue)
    : null
}

async function readResult(response: Response, preferHeaderCursor: boolean): Promise<ClientResponse> {
  const data = await responseData(response)
  const bodyCursor = validCursor(data.cursor)
  const cursor = preferHeaderCursor ? headerCursor(response) ?? bodyCursor : bodyCursor
  return { status: response.status, data, cursor }
}

export function createQualificationClient(apiToken: string, fixtureToken: string, request: FetchRequest = fetch) {
  async function send({ url, token, method, body, timeoutMs }: {
    url: URL
    token: string
    method: string
    body?: object
    timeoutMs?: number
  }) {
    const response = await request(url, {
      method,
      redirect: "error",
      signal: requestTimeout(timeoutMs),
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": USER_AGENT,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    return readResult(response, method === "GET")
  }

  return {
    api(path: string, options: ApiOptions = {}) {
      const url = safeApiUrl(path)
      return send({ url, token: apiToken, method: options.method ?? "GET", body: options.body, timeoutMs: options.timeoutMs })
    },
    fixture(action: FixtureAction, body: object) {
      if (action !== "inspect" && action !== "restart" && action !== "expire") throw new TypeError("unsupported fixture action")
      const url = new URL(`${WORK_REPLY_QUALIFICATION_PATH}${action}`, WORK_REPLY_QUALIFICATION_ORIGIN)
      return send({ url, token: fixtureToken, method: "POST", body })
    },
  }
}

export { WORK_REPLY_QUALIFICATION_KEY }
