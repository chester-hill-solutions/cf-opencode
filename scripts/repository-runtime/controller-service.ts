import { createHash, randomUUID, timingSafeEqual } from "node:crypto"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import {
  controllerAdmitRequestSchema, controllerAdmitResultSchema, controllerAssociationsRequestSchema,
  controllerAssociationsResultSchema, controllerRefusalSchema, controllerReplaceRequestSchema,
  controllerReplaceResultSchema, controllerResolveRequestSchema, controllerResolveResultSchema,
  objectiveControllerEndpointSchema, objectiveControllerMaxBodyBytes, objectiveControllerMaxResponseBytes,
  objectiveControllerOperations, objectiveControllerTokenSchema, type ObjectiveControllerOperation,
} from "./controller-protocol"
import { parseWorkspaceRepositoryReceipt } from "../../src/workspace-repository"
import {
  admitObjectiveStore, readStoreAssociations, replaceObjectiveStore, resolveObjectiveStore,
  validStoreMapIntegrityKey, type StoreMapOptions,
} from "./store-map"

// Synthetic/reference loopback controller service. It owns one controller root
// and exposes only explicit mapping operations over an authenticated, bounded
// JSON interface. It is not a deployed production service or signing authority.
// The persistent map remains in the controller root; no Cloudflare storage is
// used, and callers never supply store paths.

export type ObjectiveControllerServiceOptions = {
  controller: string
  token: string
  port?: number
  /** Optional local HMAC key for the controller map. Never returned to clients. */
  integrityKey?: string
  /** Optional prior local key accepted until the next map write reseals with integrityKey. */
  previousIntegrityKey?: string
}
export type ObjectiveControllerService = {
  endpoint: string
  port: number
  close: () => Promise<void>
}

type ServiceContext = {
  controller: string
  basePath: string
  authorizationDigest: Buffer
  storeMapOptions: StoreMapOptions
}

class ServiceRejection extends Error {
  readonly status: number
  constructor(status: number) {
    super("Objective controller request rejected")
    this.status = status
  }
}

function refuseConfiguration(): Error {
  return new Error("Objective controller configuration is invalid")
}

function servicePort(portOption: number | undefined): number {
  const port = portOption ?? 0
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw refuseConfiguration()
  return port
}

function serviceStoreMapOptions(options: ObjectiveControllerServiceOptions): StoreMapOptions {
  if (options.integrityKey !== undefined && !validStoreMapIntegrityKey(options.integrityKey)) throw refuseConfiguration()
  if (options.previousIntegrityKey !== undefined &&
    (!validStoreMapIntegrityKey(options.previousIntegrityKey) || options.integrityKey === undefined)) {
    throw refuseConfiguration()
  }
  return { integrityKey: options.integrityKey, previousIntegrityKey: options.previousIntegrityKey }
}

function serviceConfiguration(options: ObjectiveControllerServiceOptions) {
  const { controller } = options
  if (typeof controller !== "string" || controller.length === 0 || controller.length > 4096 || controller.includes("\0")) {
    throw refuseConfiguration()
  }
  const token = objectiveControllerTokenSchema.safeParse(options.token)
  if (!token.success) throw refuseConfiguration()
  return {
    controller, token: token.data, port: servicePort(options.port),
    storeMapOptions: serviceStoreMapOptions(options),
  }
}

function sendEmpty(response: ServerResponse, status: number, close = false) {
  response.statusCode = status
  if (close) response.setHeader("connection", "close")
  response.end()
}

function sendJson(response: ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body)
  if (Buffer.byteLength(payload) > objectiveControllerMaxResponseBytes) {
    sendEmpty(response, 500)
    return
  }
  response.statusCode = status
  response.setHeader("content-type", "application/json")
  response.setHeader("cache-control", "no-store")
  response.setHeader("x-content-type-options", "nosniff")
  response.end(payload)
}

function sendRejection(response: ServerResponse, rejection: ServiceRejection) {
  sendEmpty(response, rejection.status, rejection.status === 413)
}

function declaredBodyLength(request: IncomingMessage): number | undefined {
  const header = request.headers["content-length"]
  if (header === undefined) return undefined
  if (typeof header !== "string" || !/^\d{1,9}$/.test(header)) throw new ServiceRejection(400)
  return Number(header)
}

function readBoundedBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = declaredBodyLength(request)
    if (declared !== undefined && declared > objectiveControllerMaxBodyBytes) {
      reject(new ServiceRejection(413))
      return
    }
    const chunks: Buffer[] = []
    let total = 0
    const cleanup = () => {
      request.off("data", onData)
      request.off("end", onEnd)
      request.off("error", onError)
    }
    const onData = (chunk: Buffer) => {
      total += chunk.length
      if (total > objectiveControllerMaxBodyBytes) {
        cleanup()
        reject(new ServiceRejection(413))
        return
      }
      chunks.push(chunk)
    }
    const onEnd = () => { cleanup(); resolve(Buffer.concat(chunks)) }
    const onError = () => { cleanup(); reject(new ServiceRejection(400)) }
    request.on("data", onData)
    request.on("end", onEnd)
    request.on("error", onError)
  })
}

function authorized(request: IncomingMessage, expectedDigest: Buffer): boolean {
  const header = request.headers.authorization
  const candidate = typeof header === "string" ? header : ""
  const digest = createHash("sha256").update(candidate).digest()
  return timingSafeEqual(digest, expectedDigest)
}

function isJsonContentType(header: string | undefined): boolean {
  return typeof header === "string" && /^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(header.trim())
}

function resolveOperation(pathname: string, basePath: string): ObjectiveControllerOperation | undefined {
  const prefix = basePath + "/"
  if (!pathname.startsWith(prefix)) return undefined
  const operation = pathname.slice(prefix.length)
  return objectiveControllerOperations.includes(operation as ObjectiveControllerOperation)
    ? operation as ObjectiveControllerOperation : undefined
}

function parseRequest<T>(schema: {
  safeParse(value: unknown): { success: true; data: T } | { success: false }
}, value: unknown): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw new ServiceRejection(400)
  return parsed.data
}

function validateRepositoryReceipt(value: unknown) {
  try { parseWorkspaceRepositoryReceipt(value) }
  catch { throw new ServiceRejection(400) }
}

async function executeOperation(
  controller: string, storeMapOptions: StoreMapOptions, operation: ObjectiveControllerOperation, raw: unknown,
) {
  switch (operation) {
    case "admit": {
      const input = parseRequest(controllerAdmitRequestSchema, raw)
      validateRepositoryReceipt(input.repository)
      return controllerAdmitResultSchema.parse(await admitObjectiveStore(controller, input, storeMapOptions))
    }
    case "resolve": {
      const input = parseRequest(controllerResolveRequestSchema, raw)
      const resolved = await resolveObjectiveStore(controller, input.identity, input.binding, storeMapOptions)
      return controllerResolveResultSchema.parse({
        storeID: resolved.storeID, associationSHA256: resolved.associationSHA256,
      })
    }
    case "replace": {
      const input = parseRequest(controllerReplaceRequestSchema, raw)
      return controllerReplaceResultSchema.parse(await replaceObjectiveStore(controller, input, storeMapOptions))
    }
    case "associations": {
      parseRequest(controllerAssociationsRequestSchema, raw)
      return controllerAssociationsResultSchema.parse(await readStoreAssociations(controller, storeMapOptions))
    }
  }
}

function refusalReason(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("reason" in error)) return undefined
  const reason = error.reason
  if (typeof reason !== "string" || reason.length === 0 || reason.length > 200) return undefined
  return controllerRefusalSchema.safeParse({ error: reason }).success ? reason : undefined
}

async function routeRequest(request: IncomingMessage, response: ServerResponse, context: ServiceContext) {
  if (request.method !== "POST") { sendEmpty(response, 405); return }
  const url = new URL(request.url ?? "/", "http://127.0.0.1")
  if (url.search) { sendEmpty(response, 404); return }
  const operation = resolveOperation(url.pathname, context.basePath)
  if (!operation) { sendEmpty(response, 404); return }
  if (!authorized(request, context.authorizationDigest)) { sendEmpty(response, 401); return }
  if (!isJsonContentType(request.headers["content-type"])) { sendEmpty(response, 415); return }
  const body = await readBoundedBody(request)
  if (body.byteLength === 0) throw new ServiceRejection(400)
  let raw: unknown
  try { raw = JSON.parse(body.toString("utf8")) } catch { throw new ServiceRejection(400) }
  sendJson(response, 200, await executeOperation(context.controller, context.storeMapOptions, operation, raw))
}

async function handleRequest(request: IncomingMessage, response: ServerResponse, context: ServiceContext) {
  try { await routeRequest(request, response, context) }
  catch (error) {
    if (error instanceof ServiceRejection) { sendRejection(response, error); return }
    const reason = refusalReason(error)
    if (reason !== undefined) { sendJson(response, 409, { error: reason }); return }
    sendEmpty(response, 500)
  }
}

function listen(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const failed = (error: Error) => { server.off("listening", ready); reject(error) }
    const ready = () => {
      server.off("error", failed)
      const address = server.address()
      if (address && typeof address !== "string") resolve(address.port)
      else reject(new Error("Objective controller did not bind loopback"))
    }
    server.once("error", failed)
    server.once("listening", ready)
    server.listen(port, "127.0.0.1")
  })
}

export async function startObjectiveControllerService(
  options: ObjectiveControllerServiceOptions,
): Promise<ObjectiveControllerService> {
  const config = serviceConfiguration(options)
  const basePath = "/objective-store/v1/" + randomUUID()
  const context: ServiceContext = {
    controller: config.controller, basePath,
    authorizationDigest: createHash("sha256").update("Bearer " + config.token).digest(),
    storeMapOptions: config.storeMapOptions,
  }
  const server = createServer({ maxHeaderSize: 8192 }, (request, response) => {
    void handleRequest(request, response, context)
  })
  server.requestTimeout = 10_000
  server.headersTimeout = 10_000
  server.keepAliveTimeout = 1_000
  server.maxHeadersCount = 32
  server.maxConnections = 16
  try {
    const port = await listen(server, config.port)
    const endpoint = objectiveControllerEndpointSchema.parse("http://127.0.0.1:" + port + basePath)
    let closed = false
    const close = () => {
      if (closed) return Promise.resolve()
      closed = true
      return new Promise<void>(resolve => {
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
    }
    return { endpoint, port, close }
  } catch (error) {
    server.close()
    throw error
  }
}
