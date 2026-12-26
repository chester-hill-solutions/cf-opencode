import { createSseParser, type SseMessage } from "../../src/sse"

export interface RetryPolicy {
  maxAttempts: number
  baseDelayMs: number
  maxDelayMs: number
}

export type TransportFailure = "timeout" | "network" | "edge_not_ready" | "body_too_large" | "invalid_url"

export interface HttpResult {
  status: number
  ok: boolean
  code?: string
  json?: unknown
  text?: string
  headers: { retryAfter?: string | null; contentType?: string | null }
  latencyMs: number
  attempts: number
  error?: TransportFailure
}

export interface HttpRequest {
  path: string
  method?: string
  headers?: Record<string, string>
  token?: string
  body?: unknown
  timeoutMs?: number
  retry?: Partial<RetryPolicy>
}

export interface HttpClientOptions {
  baseUrl: string
  fetchImpl?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  defaultTimeoutMs?: number
  maxBodyBytes?: number
  defaultRetry?: Partial<RetryPolicy>
  sseMaxDurationMs?: number
  sseIdleTimeoutMs?: number
}

const DEFAULT_TIMEOUT_MS = 15_000
const DEFAULT_MAX_BODY_BYTES = 65_536
const DEFAULT_RETRY: RetryPolicy = { maxAttempts: 3, baseDelayMs: 250, maxDelayMs: 2_000 }
const PRE_REQUEST_CODES = new Set([
  "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "ConnectionRefused",
])

function defaultSleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined
  const record = error as { code?: unknown; cause?: unknown }
  if (typeof record.code === "string") return record.code
  const cause = record.cause
  if (typeof cause === "object" && cause !== null && typeof (cause as { code?: unknown }).code === "string") {
    return (cause as { code: string }).code
  }
  return undefined
}

/** Only connection-refused/DNS failures before any request bytes are sent are safe to retry. */
export function isPreRequestConnectionError(error: unknown): boolean {
  const code = errorCode(error)
  return typeof code === "string" && PRE_REQUEST_CODES.has(code)
}

export function isEdgeNotReady(status: number, bodyText: string): boolean {
  if (status !== 404) return false
  if (bodyText.includes("error code: 1042")) return true
  return bodyText.includes("<title>Page not found</title>") &&
    bodyText.includes("workers.cloudflare.com/favicon.ico")
}

function retryPolicy(override: Partial<RetryPolicy> | undefined, base: RetryPolicy): RetryPolicy {
  const maxAttempts = Math.min(6, Math.max(1, Math.trunc(override?.maxAttempts ?? base.maxAttempts)))
  const baseDelayMs = Math.max(0, override?.baseDelayMs ?? base.baseDelayMs)
  const maxDelayMs = Math.max(baseDelayMs, override?.maxDelayMs ?? base.maxDelayMs)
  return { maxAttempts, baseDelayMs, maxDelayMs }
}

function backoff(policy: RetryPolicy, attempt: number): number {
  return Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (attempt - 1))
}

function abortError(error: unknown): boolean {
  const name = typeof error === "object" && error !== null ? (error as { name?: unknown }).name : undefined
  return name === "AbortError" || name === "TimeoutError"
}

function requestHeaders(request: HttpRequest): Headers {
  const headers = new Headers(request.headers)
  if (request.token) headers.set("authorization", `Bearer ${request.token}`)
  if (request.body !== undefined && !headers.has("content-type")) headers.set("content-type", "application/json")
  return headers
}

async function readBoundedText(response: Response, maxBytes: number): Promise<{ text: string; tooLarge: boolean }> {
  if (!response.body) return { text: "", tooLarge: false }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ""
  let bytes = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    bytes += value.byteLength
    if (bytes > maxBytes) {
      await reader.cancel().catch(() => undefined)
      return { text: "", tooLarge: true }
    }
    text += decoder.decode(value, { stream: true })
  }
  text += decoder.decode()
  return { text, tooLarge: false }
}

function headersView(response: Response) {
  return {
    retryAfter: response.headers.get("retry-after"),
    contentType: response.headers.get("content-type"),
  }
}

function parseJsonBody(text: string): unknown {
  if (!text) return undefined
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

function stableCode(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const record = value as { code?: unknown; error?: unknown }
  if (typeof record.code === "string" && record.code.length <= 80) return record.code
  if (typeof record.error === "string" && record.error.length <= 80 && /^[a-z0-9_.-]+$/.test(record.error)) {
    return record.error
  }
  return undefined
}

export class HttpClient {
  readonly baseUrl: string
  private readonly origin: string
  private readonly fetchImpl: typeof fetch
  private readonly sleep: (ms: number) => Promise<void>
  private readonly timeoutMs: number
  private readonly maxBodyBytes: number
  private readonly retry: RetryPolicy
  private readonly sseMaxDurationMs: number
  private readonly sseIdleTimeoutMs: number

  constructor(options: HttpClientOptions) {
    let parsed: URL
    try {
      parsed = new URL(options.baseUrl)
    } catch {
      throw new Error("invalid_base_url")
    }
    this.baseUrl = parsed.origin
    this.origin = parsed.origin
    this.fetchImpl = options.fetchImpl ?? fetch
    this.sleep = options.sleep ?? defaultSleep
    this.timeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS
    this.maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
    this.retry = retryPolicy(options.defaultRetry, DEFAULT_RETRY)
    this.sseMaxDurationMs = options.sseMaxDurationMs ?? 30_000
    this.sseIdleTimeoutMs = options.sseIdleTimeoutMs ?? 5_000
  }

  private targetUrl(path: string): URL | undefined {
    if (!path.startsWith("/") || path.startsWith("//")) return undefined
    try {
      const url = new URL(path, this.baseUrl)
      return url.origin === this.origin ? url : undefined
    } catch {
      return undefined
    }
  }

  private async fetchOnce(url: URL, request: HttpRequest, timeoutMs: number) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const init: RequestInit = {
        method: request.method ?? "GET",
        headers: requestHeaders(request),
        signal: controller.signal,
        ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
      }
      const response = await this.fetchImpl(url, init)
      const { text, tooLarge } = await readBoundedText(response, this.maxBodyBytes)
      return { response, text, tooLarge }
    } finally {
      clearTimeout(timer)
    }
  }

  private async attemptRequest(
    url: URL, request: HttpRequest, timeoutMs: number,
  ): Promise<
    | { kind: "response"; response: Response; text: string; tooLarge: boolean }
    | { kind: "failed"; error: TransportFailure; retryable: boolean }
  > {
    try {
      const result = await this.fetchOnce(url, request, timeoutMs)
      return { kind: "response", ...result }
    } catch (error) {
      const retryable = isPreRequestConnectionError(error)
      return { kind: "failed", error: abortError(error) ? "timeout" : "network", retryable }
    }
  }

  private async execute(request: HttpRequest): Promise<{ status: number; response?: Response; text: string; attempts: number; error?: TransportFailure }> {
    const url = this.targetUrl(request.path)
    if (!url) return { status: 0, text: "", attempts: 0, error: "invalid_url" }
    const policy = retryPolicy(request.retry, this.retry)
    const timeoutMs = Math.max(1, request.timeoutMs ?? this.timeoutMs)
    for (let attempt = 1; attempt <= policy.maxAttempts; attempt += 1) {
      const step = await this.attemptRequest(url, request, timeoutMs)
      if (step.kind === "failed") {
        if (step.retryable && attempt < policy.maxAttempts) {
          await this.sleep(backoff(policy, attempt))
          continue
        }
        return { status: 0, text: "", attempts: attempt, error: step.error }
      }
      if (step.tooLarge) return { status: step.response.status, response: step.response, text: "", attempts: attempt, error: "body_too_large" }
      if (isEdgeNotReady(step.response.status, step.text)) {
        if (attempt < policy.maxAttempts) {
          await this.sleep(backoff(policy, attempt))
          continue
        }
        return { status: step.response.status, response: step.response, text: step.text, attempts: attempt, error: "edge_not_ready" }
      }
      return { status: step.response.status, response: step.response, text: step.text, attempts: attempt }
    }
    return { status: 0, text: "", attempts: policy.maxAttempts, error: "network" }
  }

  async request(request: HttpRequest): Promise<HttpResult> {
    const startedAt = Date.now()
    const outcome = await this.execute(request)
    const latencyMs = Date.now() - startedAt
    const json = parseJsonBody(outcome.text)
    const code = stableCode(json)
    const status = outcome.status
    const ok = outcome.error === undefined && status >= 200 && status < 300
    return {
      status,
      ok,
      ...(code ? { code } : {}),
      ...(json === undefined ? {} : { json }),
      ...(outcome.text ? { text: outcome.text } : {}),
      headers: outcome.response ? headersView(outcome.response) : {},
      latencyMs,
      attempts: outcome.attempts,
      ...(outcome.error ? { error: outcome.error } : {}),
    }
  }

  get(path: string, options: Omit<HttpRequest, "path" | "method"> = {}): Promise<HttpResult> {
    return this.request({ ...options, path, method: "GET" })
  }

  post(path: string, body: unknown, options: Omit<HttpRequest, "path" | "method" | "body"> = {}): Promise<HttpResult> {
    return this.request({ ...options, path, method: "POST", body })
  }

  put(path: string, body: unknown, options: Omit<HttpRequest, "path" | "method" | "body"> = {}): Promise<HttpResult> {
    return this.request({ ...options, path, method: "PUT", body })
  }

  delete(path: string, options: Omit<HttpRequest, "path" | "method"> = {}): Promise<HttpResult> {
    return this.request({ ...options, path, method: "DELETE" })
  }

  private async handleSseResponse(input: {
    response: Response
    attempt: number
    startedAt: number
    controller: AbortController
    canRetry: boolean
  }): Promise<{ kind: "retry" } | { kind: "result"; result: SseOpenResult }> {
    const { response, attempt, startedAt, controller, canRetry } = input
    const latencyMs = Date.now() - startedAt
    if (response.status === 404) {
      const { text } = await readBoundedText(response, 4_096)
      if (isEdgeNotReady(response.status, text)) {
        if (canRetry) return { kind: "retry" }
        return { kind: "result", result: { ok: false, status: 404, attempts: attempt, latencyMs, error: "edge_not_ready" } }
      }
      const json = parseJsonBody(text)
      return { kind: "result", result: { ok: false, status: 404, attempts: attempt, latencyMs, code: stableCode(json), json } }
    }
    if (!response.ok || !response.body) {
      const { text } = await readBoundedText(response, this.maxBodyBytes)
      const json = parseJsonBody(text)
      return {
        kind: "result",
        result: { ok: false, status: response.status, attempts: attempt, latencyMs, code: stableCode(json), json },
      }
    }
    const session = new SseSession({
      body: response.body, status: response.status, attempts: attempt, latencyMs,
      controller, maxDurationMs: this.sseMaxDurationMs, idleTimeoutMs: this.sseIdleTimeoutMs,
    })
    return { kind: "result", result: { ok: true, status: response.status, attempts: attempt, latencyMs, session } }
  }

  private async openSseAttempt(input: {
    url: URL
    request: Omit<HttpRequest, "method">
    timeoutMs: number
    attempt: number
    startedAt: number
    canRetry: boolean
  }): Promise<{ kind: "retry" } | { kind: "result"; result: SseOpenResult }> {
    const { url, request, timeoutMs, attempt, startedAt, canRetry } = input
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const headers = requestHeaders(request)
      headers.set("accept", "text/event-stream")
      const response = await this.fetchImpl(url, { method: "GET", headers, signal: controller.signal })
      clearTimeout(timer)
      return await this.handleSseResponse({ response, attempt, startedAt, controller, canRetry })
    } catch (error) {
      clearTimeout(timer)
      controller.abort()
      const latencyMs = Date.now() - startedAt
      if (abortError(error)) return { kind: "result", result: { ok: false, status: 0, attempts: attempt, latencyMs, error: "timeout" } }
      if (isPreRequestConnectionError(error) && canRetry) return { kind: "retry" }
      return { kind: "result", result: { ok: false, status: 0, attempts: attempt, latencyMs, error: "network" } }
    }
  }

  async openSse(request: Omit<HttpRequest, "method">): Promise<SseOpenResult> {
    const url = this.targetUrl(request.path)
    if (!url) return { ok: false, status: 0, attempts: 0, latencyMs: 0, error: "invalid_url" }
    const policy = retryPolicy(request.retry, this.retry)
    const timeoutMs = Math.max(1, request.timeoutMs ?? this.timeoutMs)
    const startedAt = Date.now()
    for (let attempt = 1; attempt <= policy.maxAttempts; attempt += 1) {
      const step = await this.openSseAttempt({
        url, request, timeoutMs, attempt, startedAt, canRetry: attempt < policy.maxAttempts,
      })
      if (step.kind === "result") return step.result
      await this.sleep(backoff(policy, attempt))
    }
    return { ok: false, status: 0, attempts: policy.maxAttempts, latencyMs: Date.now() - startedAt, error: "network" }
  }
}

export interface SseEvent {
  event?: string
  data?: string
  id?: string
  receivedAt: number
}

export type SseReadResult =
  | { kind: "event"; event: SseEvent }
  | { kind: "end" }
  | { kind: "timeout" }

export interface SseSessionOptions {
  body: ReadableStream<Uint8Array>
  status: number
  attempts: number
  latencyMs: number
  controller: AbortController
  maxDurationMs: number
  idleTimeoutMs: number
}

export class SseSession {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>
  private readonly decoder = new TextDecoder()
  private readonly queue: SseEvent[] = []
  private readonly parse: (chunk: string) => void
  private activePump: Promise<boolean> | undefined
  private done = false
  private buffer = ""
  private lifetimeTimer: ReturnType<typeof setTimeout> | undefined
  private readonly controller: AbortController
  private readonly idleTimeoutMs: number
  readonly status: number
  readonly attempts: number
  readonly latencyMs: number

  constructor(options: SseSessionOptions) {
    this.reader = options.body.getReader()
    this.status = options.status
    this.attempts = options.attempts
    this.latencyMs = options.latencyMs
    this.controller = options.controller
    this.idleTimeoutMs = options.idleTimeoutMs
    this.parse = createSseParser((message: SseMessage) => {
      const event: SseEvent = { receivedAt: Date.now() }
      if (message.event !== undefined) event.event = message.event
      if (message.data !== undefined) event.data = message.data
      if (message.id !== undefined) event.id = message.id
      this.queue.push(event)
    })
    this.lifetimeTimer = setTimeout(() => {
      this.controller.abort()
      void this.reader.cancel().catch(() => undefined)
    }, options.maxDurationMs)
  }

  private flushParser(): void {
    if (this.buffer.trim().length === 0) return
    this.parse("\n\n")
    this.buffer = ""
  }

  private async pumpOnce(): Promise<boolean> {
    if (this.done) return false
    try {
      const { done, value } = await this.reader.read()
      if (done) {
        this.buffer += this.decoder.decode()
        this.flushParser()
        this.done = true
        return false
      }
      if (value) {
        const chunk = this.decoder.decode(value, { stream: true })
        this.buffer += chunk
        this.parse(chunk)
      }
      return true
    } catch {
      this.done = true
      return false
    }
  }

  private pump(): Promise<boolean> {
    if (this.done) return Promise.resolve(false)
    if (this.activePump) return this.activePump
    this.activePump = this.pumpOnce().finally(() => { this.activePump = undefined })
    return this.activePump
  }

  async readEvent(timeoutMs = this.idleTimeoutMs): Promise<SseReadResult> {
    const deadline = Date.now() + Math.max(1, timeoutMs)
    for (;;) {
      const next = this.queue.shift()
      if (next) return { kind: "event", event: next }
      if (this.done) return { kind: "end" }
      const remaining = deadline - Date.now()
      if (remaining <= 0) return { kind: "timeout" }
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeout = new Promise<"timeout">(resolve => {
        timer = setTimeout(() => resolve("timeout"), remaining)
      })
      const step = await Promise.race([this.pump().then(ok => ok ? "progress" as const : "end" as const), timeout])
      if (timer !== undefined) clearTimeout(timer)
      if (step === "timeout") return { kind: "timeout" }
      if (step === "end" && this.queue.length === 0) return { kind: "end" }
    }
  }

  async readUntil(
    predicate: (event: SseEvent) => boolean,
    timeoutMs = this.idleTimeoutMs,
  ): Promise<{ events: SseEvent[]; matched?: SseEvent; ended: boolean; timedOut: boolean }> {
    const events: SseEvent[] = []
    const deadline = Date.now() + Math.max(1, timeoutMs)
    for (;;) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) return { events, ended: false, timedOut: true }
      const result = await this.readEvent(remaining)
      if (result.kind === "timeout") return { events, ended: false, timedOut: true }
      if (result.kind === "end") return { events, ended: true, timedOut: false }
      events.push(result.event)
      if (predicate(result.event)) return { events, matched: result.event, ended: false, timedOut: false }
    }
  }

  async cancel(): Promise<void> {
    if (this.lifetimeTimer !== undefined) clearTimeout(this.lifetimeTimer)
    this.lifetimeTimer = undefined
    this.done = true
    this.controller.abort()
    await this.reader.cancel().catch(() => undefined)
  }
}

export interface SseOpenResult {
  ok: boolean
  status: number
  attempts: number
  latencyMs: number
  code?: string
  json?: unknown
  error?: TransportFailure
  session?: SseSession
}
