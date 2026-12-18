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
// response validation. It never retries, so duplicate admission stays
// idempotent at the controller and a lost reply fails closed.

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

const defaultFetcher: ObjectiveControllerFetch = (url, init) => fetch(url, init)

function clientConfiguration(options: ObjectiveControllerClientOptions) {
  const endpoint = objectiveControllerEndpointSchema.safeParse(options.endpoint)
  const token = objectiveControllerTokenSchema.safeParse(options.token)
  const timeout = objectiveControllerTimeoutSchema.safeParse(options.timeoutMs ?? objectiveControllerDefaultTimeoutMs)
  if (!endpoint.success || !token.success || !timeout.success) {
    throw new Error("Objective controller configuration is invalid")
  }
  return { endpoint: endpoint.data, token: token.data, timeoutMs: timeout.data, fetcher: options.fetcher ?? defaultFetcher }
}

function encodeRequestBody(payload: unknown): string {
  let serialized: string | undefined
  try { serialized = JSON.stringify(payload) }
  catch { throw new Error("Objective controller request is malformed") }
  if (serialized === undefined || new TextEncoder().encode(serialized).byteLength > objectiveControllerMaxBodyBytes) {
    throw new Error("Objective controller request is too large")
  }
  return serialized
}

async function readBoundedResponse(response: Response): Promise<string> {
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
        throw new Error("Objective controller response is too large")
      }
      chunks.push(next.value)
    }
  } finally { reader.releaseLock() }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength }
  return new TextDecoder().decode(merged)
}

async function parseBoundedJson(response: Response): Promise<unknown> {
  let text: string
  try { text = await readBoundedResponse(response) }
  catch (error) {
    if (error instanceof Error && error.message === "Objective controller response is too large") throw error
    throw new Error("Objective controller unavailable")
  }
  try { return JSON.parse(text) } catch { throw new Error("Objective controller response was malformed") }
}

async function refusalError(response: Response): Promise<Error> {
  const value = await parseBoundedJson(response)
  const parsed = controllerRefusalSchema.safeParse(value)
  if (!parsed.success) return new Error("Objective controller response was malformed")
  return new Error("Objective store unavailable: " + parsed.data.error)
}

async function discardResponse(response: Response) {
  if (response.body) await response.body.cancel().catch(() => undefined)
}

export function createObjectiveControllerClient(options: ObjectiveControllerClientOptions) {
  const config = clientConfiguration(options)
  async function call<T>(operation: ObjectiveControllerOperation, payload: unknown, schema: {
    safeParse(value: unknown): { success: true; data: T } | { success: false }
  }): Promise<T> {
    const body = encodeRequestBody(payload)
    let response: Response
    try {
      response = await config.fetcher(config.endpoint + "/" + operation, {
        method: "POST",
        headers: { authorization: "Bearer " + config.token, "content-type": "application/json" },
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(config.timeoutMs),
      })
    } catch { throw new Error("Objective controller unavailable") }
    if (response.status === 409) throw await refusalError(response)
    if (response.status !== 200) {
      await discardResponse(response)
      throw new Error("Objective controller request refused")
    }
    const value = await parseBoundedJson(response)
    const parsed = schema.safeParse(value)
    if (!parsed.success) throw new Error("Objective controller response was malformed")
    return parsed.data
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
