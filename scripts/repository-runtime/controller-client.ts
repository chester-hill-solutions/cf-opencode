import {
  controllerAdmitResultSchema, controllerAssociationsResultSchema, controllerRefusalSchema,
  controllerReplaceResultSchema, controllerResolveResultSchema, objectiveControllerDefaultTimeoutMs,
  objectiveControllerEndpointSchema, objectiveControllerMaxBodyBytes, objectiveControllerMaxResponseBytes,
  objectiveControllerTimeoutSchema, objectiveControllerTokenSchema, type ObjectiveControllerAdmitResult,
  type ObjectiveControllerAssociationsResult, type ObjectiveControllerOperation,
  type ObjectiveControllerReplaceResult, type ObjectiveControllerResolveResult,
} from "./controller-protocol"

// Trusted host/Worker-side adapter for the synthetic loopback Objective-store
// controller. Requests carry only identity, binding and opaque store IDs; no
// caller path. Each call has one bounded attempt, manual redirects and strict
// response validation. It never retries, so a timeout or lost reply may already
// have applied an admit or replace; safety relies on one attempt, idempotent
// admission and explicit authorized replacement. Every failure is a typed
// ObjectiveControllerError so callers can branch on class or code.

export type ObjectiveControllerFetch = (
  url: string,
  init: {
    method: "POST"
    headers: Record<string, string>
    body: string
    redirect: "manual"
    signal: AbortSignal
  },
) => Promise<Response>

export type ObjectiveControllerClientOptions = {
  endpoint: string
  token: string
  timeoutMs?: number
  fetcher?: ObjectiveControllerFetch
}

export type ObjectiveControllerConfigurationField = "endpoint" | "token" | "timeout"
export type ObjectiveControllerRequestErrorCode = "invalid_request" | "request_too_large"
export type ObjectiveControllerResponseErrorCode = "oversized_response" | "malformed_response"
export type ObjectiveControllerErrorCode =
  | "invalid_endpoint" | "invalid_token" | "invalid_timeout"
  | ObjectiveControllerRequestErrorCode
  | "timeout" | "transport" | "redirect" | "status"
  | ObjectiveControllerResponseErrorCode
  | "refusal"

type ObjectiveControllerErrorDetails = {
  status?: number
  reason?: string
  field?: ObjectiveControllerConfigurationField
}

export class ObjectiveControllerError extends Error {
  readonly code: ObjectiveControllerErrorCode
  readonly status: number | undefined
  readonly reason: string | undefined
  readonly field: ObjectiveControllerConfigurationField | undefined
  constructor(code: ObjectiveControllerErrorCode, message: string, details: ObjectiveControllerErrorDetails = {}) {
    super(message)
    this.name = "ObjectiveControllerError"
    this.code = code
    this.status = details.status
    this.reason = details.reason
    this.field = details.field
  }
}

const configurationCodes: Record<ObjectiveControllerConfigurationField,
  "invalid_endpoint" | "invalid_token" | "invalid_timeout"> = {
  endpoint: "invalid_endpoint", token: "invalid_token", timeout: "invalid_timeout",
}

export class ObjectiveControllerConfigurationError extends ObjectiveControllerError {
  constructor(field: ObjectiveControllerConfigurationField) {
    super(configurationCodes[field], "Objective controller configuration is invalid", { field })
    this.name = "ObjectiveControllerConfigurationError"
  }
}

export class ObjectiveControllerRequestError extends ObjectiveControllerError {
  constructor(code: ObjectiveControllerRequestErrorCode) {
    super(code, code === "invalid_request"
      ? "Objective controller request is malformed" : "Objective controller request is too large")
    this.name = "ObjectiveControllerRequestError"
  }
}

export class ObjectiveControllerTimeoutError extends ObjectiveControllerError {
  constructor() {
    super("timeout", "Objective controller timed out")
    this.name = "ObjectiveControllerTimeoutError"
  }
}

export class ObjectiveControllerTransportError extends ObjectiveControllerError {
  constructor() {
    super("transport", "Objective controller unavailable")
    this.name = "ObjectiveControllerTransportError"
  }
}

export class ObjectiveControllerRedirectError extends ObjectiveControllerError {
  constructor() {
    super("redirect", "Objective controller redirect was refused")
    this.name = "ObjectiveControllerRedirectError"
  }
}

export class ObjectiveControllerStatusError extends ObjectiveControllerError {
  constructor(status: number) {
    super("status", "Objective controller request refused", { status })
    this.name = "ObjectiveControllerStatusError"
  }
}

export class ObjectiveControllerResponseError extends ObjectiveControllerError {
  constructor(code: ObjectiveControllerResponseErrorCode) {
    super(code, code === "oversized_response"
      ? "Objective controller response is too large" : "Objective controller response was malformed")
    this.name = "ObjectiveControllerResponseError"
  }
}

export class ObjectiveControllerRefusalError extends ObjectiveControllerError {
  constructor(reason: string) {
    super("refusal", "Objective store unavailable: " + reason, { status: 409, reason })
    this.name = "ObjectiveControllerRefusalError"
  }
}

const defaultFetcher: ObjectiveControllerFetch = (url, init) => fetch(url, init)

type ClientConfig = {
  endpoint: string
  token: string
  timeoutMs: number
  fetcher: ObjectiveControllerFetch
}

function clientConfiguration(options: ObjectiveControllerClientOptions): ClientConfig {
  const endpoint = objectiveControllerEndpointSchema.safeParse(options.endpoint)
  if (!endpoint.success) throw new ObjectiveControllerConfigurationError("endpoint")
  const token = objectiveControllerTokenSchema.safeParse(options.token)
  if (!token.success) throw new ObjectiveControllerConfigurationError("token")
  const timeout = objectiveControllerTimeoutSchema.safeParse(options.timeoutMs ?? objectiveControllerDefaultTimeoutMs)
  if (!timeout.success) throw new ObjectiveControllerConfigurationError("timeout")
  return { endpoint: endpoint.data, token: token.data, timeoutMs: timeout.data, fetcher: options.fetcher ?? defaultFetcher }
}

function encodeRequestBody(payload: unknown): string {
  let serialized: string | undefined
  try { serialized = JSON.stringify(payload) }
  catch { throw new ObjectiveControllerRequestError("invalid_request") }
  if (serialized === undefined) throw new ObjectiveControllerRequestError("invalid_request")
  if (new TextEncoder().encode(serialized).byteLength > objectiveControllerMaxBodyBytes) {
    throw new ObjectiveControllerRequestError("request_too_large")
  }
  return serialized
}

async function readBoundedResponse(response: Response, timedOut: () => boolean): Promise<string> {
  if (!response.body) return ""
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      total += next.value.byteLength
      if (total > objectiveControllerMaxResponseBytes) {
        await reader.cancel().catch(() => undefined)
        throw new ObjectiveControllerResponseError("oversized_response")
      }
      chunks.push(next.value)
    }
  } catch (error) {
    if (error instanceof ObjectiveControllerError) throw error
    if (timedOut()) throw new ObjectiveControllerTimeoutError()
    throw new ObjectiveControllerTransportError()
  } finally { reader.releaseLock() }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength }
  return new TextDecoder().decode(merged)
}

async function parseBoundedJson(response: Response, timedOut: () => boolean): Promise<unknown> {
  const text = await readBoundedResponse(response, timedOut)
  try { return JSON.parse(text) }
  catch { throw new ObjectiveControllerResponseError("malformed_response") }
}

async function discardResponse(response: Response) {
  if (response.body) await response.body.cancel().catch(() => undefined)
}

function isRedirect(response: Response): boolean {
  return response.type === "opaqueredirect" || response.redirected ||
    (response.status >= 300 && response.status < 400)
}

type RequestContext = {
  operation: ObjectiveControllerOperation
  body: string
  signal: AbortSignal
  timedOut: () => boolean
}

async function performRequest<T>(config: ClientConfig, request: RequestContext, schema: {
  safeParse(value: unknown): { success: true; data: T } | { success: false }
}): Promise<T> {
  let response: Response
  try {
    response = await config.fetcher(config.endpoint + "/" + request.operation, {
      method: "POST",
      headers: { authorization: "Bearer " + config.token, "content-type": "application/json" },
      body: request.body,
      redirect: "manual",
      signal: request.signal,
    })
  } catch (error) {
    if (error instanceof ObjectiveControllerError) throw error
    if (request.timedOut()) throw new ObjectiveControllerTimeoutError()
    throw new ObjectiveControllerTransportError()
  }
  if (isRedirect(response)) {
    await discardResponse(response)
    throw new ObjectiveControllerRedirectError()
  }
  if (response.status === 409) {
    const value = await parseBoundedJson(response, request.timedOut)
    const parsed = controllerRefusalSchema.safeParse(value)
    if (!parsed.success) throw new ObjectiveControllerResponseError("malformed_response")
    throw new ObjectiveControllerRefusalError(parsed.data.error)
  }
  if (response.status !== 200) {
    await discardResponse(response)
    throw new ObjectiveControllerStatusError(response.status)
  }
  const value = await parseBoundedJson(response, request.timedOut)
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw new ObjectiveControllerResponseError("malformed_response")
  return parsed.data
}

export function createObjectiveControllerClient(options: ObjectiveControllerClientOptions) {
  const config = clientConfiguration(options)
  async function call<T>(operation: ObjectiveControllerOperation, payload: unknown, schema: {
    safeParse(value: unknown): { success: true; data: T } | { success: false }
  }): Promise<T> {
    const body = encodeRequestBody(payload)
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let timedOut = false
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true
        controller.abort()
        reject(new ObjectiveControllerTimeoutError())
      }, config.timeoutMs)
    })
    try {
      const request = performRequest(config, {
        operation, body, signal: controller.signal, timedOut: () => timedOut,
      }, schema)
      return await Promise.race([request, expired])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
  return {
    admit(input: { identity: unknown; repository: unknown }): Promise<ObjectiveControllerAdmitResult> {
      return call("admit", { identity: input.identity, repository: input.repository }, controllerAdmitResultSchema)
    },
    resolve(input: { identity: unknown; binding: unknown }): Promise<ObjectiveControllerResolveResult> {
      return call("resolve", { identity: input.identity, binding: input.binding }, controllerResolveResultSchema)
    },
    replace(input: {
      identity: unknown; binding: unknown; storeID: unknown; authorization: unknown
    }): Promise<ObjectiveControllerReplaceResult> {
      return call("replace", {
        identity: input.identity, binding: input.binding, storeID: input.storeID, authorization: input.authorization,
      }, controllerReplaceResultSchema)
    },
    associations(): Promise<ObjectiveControllerAssociationsResult> {
      return call("associations", {}, controllerAssociationsResultSchema)
    },
  }
}

export type ObjectiveControllerClient = ReturnType<typeof createObjectiveControllerClient>
