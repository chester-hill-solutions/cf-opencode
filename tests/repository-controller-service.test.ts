import { expect, test } from "bun:test"
import { createHash, randomBytes } from "node:crypto"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openObjectiveStow } from "../bench/hybrid/storage/objective-stow.mjs"
import {
  createObjectiveControllerClient, ObjectiveControllerConfigurationError, ObjectiveControllerError,
  ObjectiveControllerRedirectError, ObjectiveControllerRefusalError, ObjectiveControllerRequestError,
  ObjectiveControllerResponseError, ObjectiveControllerStatusError, ObjectiveControllerTimeoutError,
  ObjectiveControllerTransportError, type ObjectiveControllerClient, type ObjectiveControllerErrorCode,
  type ObjectiveControllerFetch,
} from "../scripts/repository-runtime/controller-client"
import {
  objectiveControllerMaxBodyBytes, objectiveControllerMaxResponseBytes,
} from "../scripts/repository-runtime/controller-protocol"
import {
  startObjectiveControllerService, type ObjectiveControllerService,
} from "../scripts/repository-runtime/controller-service"
import { startObjectiveReaderProcess } from "../scripts/repository-runtime/reader-process"
import { authenticatedObjectiveStoreResolver, storeBinding } from "../scripts/repository-runtime/store-map"

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const refused = /Objective store unavailable/

const identity = (overrides: Record<string, string> = {}) => ({
  key: "tenant:runtime:agent:bound:contract",
  tenantID: "runtime",
  agentID: "bound",
  ownerHash: digest("owner"),
  objectiveID: crypto.randomUUID(),
  turnID: "turn_" + crypto.randomUUID(),
  approvalSHA256: digest("approval"),
  ...overrides,
})
const repository = (overrides: Record<string, unknown> = {}) => ({
  schemaVersion: 1 as const,
  bindingID: crypto.randomUUID(),
  status: "bound" as const,
  repository: "https://github.com/example/fixture",
  baseBranch: "main",
  workingBranch: "fixture/contract",
  baseCommit: "a".repeat(40),
  expectedBaseCommit: "a".repeat(40),
  ...overrides,
})

type Fixture = {
  controller: string
  token: string
  service: ObjectiveControllerService
  client: ObjectiveControllerClient
}

async function serviceFixture(run: (fixture: Fixture) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "objective-controller-service-"))
  const controller = join(root, "controller")
  await mkdir(controller, { mode: 0o700 })
  const token = randomBytes(32).toString("base64url")
  const service = await startObjectiveControllerService({ controller, token })
  const client = createObjectiveControllerClient({ endpoint: service.endpoint, token })
  try { await run({ controller, token, service, client }) }
  finally { await service.close(); await rm(root, { recursive: true, force: true }) }
}

type RawOptions = {
  method?: string
  token?: string | null
  contentType?: string | null
  body?: string
  headers?: Record<string, string>
}

async function raw(fixture: Fixture, path: string, options: RawOptions = {}) {
  const headers: Record<string, string> = { ...options.headers }
  const token = options.token === undefined ? fixture.token : options.token
  if (token !== null) headers.authorization = "Bearer " + token
  if (options.contentType !== null) headers["content-type"] = options.contentType ?? "application/json"
  const method = options.method ?? "POST"
  return fetch(fixture.service.endpoint + path, {
    method, headers, body: method === "GET" ? undefined : options.body ?? "{}", redirect: "manual",
  })
}

function chunkedRequest(endpoint: string, headers: Record<string, string>, chunks: string[]) {
  const target = new URL(endpoint + "/admit")
  return new Promise<number>((resolve, reject) => {
    const req = httpRequest({
      hostname: target.hostname, port: target.port, path: target.pathname, method: "POST",
      headers: { ...headers, "transfer-encoding": "chunked" },
    }, res => { res.resume(); res.on("end", () => resolve(res.statusCode ?? 0)) })
    req.on("error", reject)
    req.setTimeout(5_000, () => req.destroy(new Error("Controller request timed out")))
    for (const chunk of chunks) req.write(chunk)
    req.end()
  })
}

function canonicalEntry(entry: Record<string, unknown>) {
  return {
    state: entry.state, identity: entry.identity, binding: entry.binding, storeID: entry.storeID,
    recordedAt: entry.recordedAt, associationSHA256: entry.associationSHA256,
    replaces: entry.replaces, replacedBy: entry.replacedBy,
  }
}
const envelope = (sequence: number, entries: Record<string, unknown>[]) =>
  digest(["objective-store-map-v1", sequence, entries.map(canonicalEntry)])

async function prepareStore(controller: string) {
  const storeID = crypto.randomUUID()
  const directory = join(controller, "stores", storeID)
  await mkdir(directory, { mode: 0o700, recursive: true })
  const store = await openObjectiveStow(directory, storeID)
  await store.close()
  return storeID
}

test("admits once through the authenticated controller service and serves audit views", () => serviceFixture(async fixture => {
  const [who, receipt] = [identity(), repository()]
  const first = await fixture.client.admit({ identity: who, repository: receipt })
  expect(first.created).toBe(true)
  expect(first.storeID).toMatch(/^[0-9a-f-]{36}$/)
  expect(first.associationSHA256).toMatch(/^[0-9a-f]{64}$/)
  const duplicate = await fixture.client.admit({ identity: who, repository: receipt })
  expect(duplicate).toEqual({ ...first, created: false })
  const resolved = await fixture.client.resolve({ identity: who, binding: storeBinding(receipt) })
  expect(resolved).toEqual({ storeID: first.storeID, associationSHA256: first.associationSHA256 })
  expect("directory" in resolved).toBe(false)
  const associations = await fixture.client.associations()
  expect(associations.sequence).toBe(1)
  expect(associations.entries).toHaveLength(1)
  expect(associations.entries[0]).toMatchObject({ state: "current", storeID: first.storeID, identity: who })
  expect(JSON.stringify(associations)).not.toContain(fixture.controller)
  const map = JSON.parse(await readFile(join(fixture.controller, "store-map.json"), "utf8")) as { sequence: number }
  expect(map.sequence).toBe(1)
}), 20_000)

test("refuses unauthorized controller requests without writing the mapping", () => serviceFixture(async fixture => {
  for (const token of [null, "wrong", fixture.token.slice(0, 31), fixture.token + "x", "Basic abc"]) {
    const response = await raw(fixture, "/admit", { token, body: "{}" })
    expect(response.status).toBe(401)
    expect(await response.text()).toBe("")
  }
  expect(await readdir(fixture.controller)).toEqual([])
}), 20_000)

test("bounds controller bodies and refuses malformed or path-bearing requests", () => serviceFixture(async fixture => {
  const [who, receipt] = [identity(), repository()]
  const body = JSON.stringify({ identity: who, repository: receipt })
  const oversized = await raw(fixture, "/admit", { body: body + " ".repeat(objectiveControllerMaxBodyBytes) })
  expect(oversized.status).toBe(413)
  const chunked = await chunkedRequest(fixture.service.endpoint, {
    authorization: "Bearer " + fixture.token, "content-type": "application/json",
  }, ["x".repeat(40 * 1024), "y".repeat(30 * 1024)])
  expect(chunked).toBe(413)
  for (const options of [
    { body: "{" }, { body: "" }, { body: "[]" }, { body: "null" }, { body: "{}" },
    { body: JSON.stringify({ identity: who, repository: receipt, directory: "/tmp/caller" }) },
    { body: JSON.stringify({ identity: who, repository: receipt, controller: "/tmp/caller" }) },
  ]) {
    const response = await raw(fixture, "/admit", options)
    expect(response.status).toBe(400)
  }
  expect((await raw(fixture, "/admit", { body, contentType: "text/plain" })).status).toBe(415)
  expect((await raw(fixture, "/admit", { body, contentType: null })).status).toBe(415)
  expect((await raw(fixture, "/unknown", { body })).status).toBe(404)
  expect((await raw(fixture, "/admit?x=1", { body })).status).toBe(404)
  expect((await raw(fixture, "/admit", { method: "GET" })).status).toBe(405)
  expect(await readdir(fixture.controller)).toEqual([])
}), 20_000)

test("refuses malformed nested payloads as bad requests without touching the mapping", () => serviceFixture(async fixture => {
  const [who, receipt] = [identity(), repository()]
  const binding = storeBinding(receipt)
  const storeID = crypto.randomUUID()
  const cases: Array<[string, unknown]> = [
    ["/admit", { identity: null, repository: receipt }],
    ["/admit", { identity: {}, repository: receipt }],
    ["/admit", { identity: { ...who, extra: true }, repository: receipt }],
    ["/admit", { identity: who, repository: { ...receipt, bindingID: "not-a-uuid" } }],
    ["/admit", { identity: who, repository: { ...receipt, extra: true } }],
    ["/admit", { identity: who, repository: { ...receipt, repository: "not-a-github-url" } }],
    ["/resolve", { identity: who, binding: [] }],
    ["/resolve", { identity: who, binding: { ...binding, baseCommit: "short" } }],
    ["/resolve", { identity: who, binding: { ...binding, extra: true } }],
    ["/replace", { identity: who, binding, storeID: "not-a-uuid", authorization: { associationSHA256: "a".repeat(64) } }],
    ["/replace", { identity: who, binding, storeID, authorization: { associationSHA256: "short" } }],
    ["/replace", { identity: who, binding, storeID, authorization: { associationSHA256: "a".repeat(64), extra: true } }],
  ]
  for (const [path, payload] of cases) {
    const response = await raw(fixture, path, { body: JSON.stringify(payload) })
    expect(response.status).toBe(400)
    expect(await response.text()).toBe("")
  }
  expect(await readdir(fixture.controller)).toEqual([])
}), 20_000)

test("refuses absent and substituted associations through the service", () => serviceFixture(async fixture => {
  const [who, receipt] = [identity(), repository()]
  const binding = storeBinding(receipt)
  const absent = await rejection(fixture.client.resolve({ identity: who, binding }))
  expect(absent).toBeInstanceOf(ObjectiveControllerRefusalError)
  expect(absent).toMatchObject({ code: "refusal", status: 409, reason: "mapping is absent" })
  expect(await readdir(fixture.controller)).toEqual([])
  const admitted = await fixture.client.admit({ identity: who, repository: receipt })
  for (const change of [{ tenantID: "other" }, { ownerHash: digest("other") }, { turnID: "turn_other" }]) {
    await expect(fixture.client.resolve({ identity: { ...who, ...change }, binding })).rejects.toThrow(refused)
  }
  for (const change of [{ bindingID: crypto.randomUUID() }, { baseCommit: "b".repeat(40) }, { workingBranch: "other" }]) {
    await expect(fixture.client.resolve({ identity: who, binding: { ...binding, ...change } })).rejects.toThrow(/mapping is absent/)
  }
  const otherWho = identity()
  const otherReceipt = repository({ workingBranch: "fixture/other" })
  const other = await fixture.client.admit({ identity: otherWho, repository: otherReceipt })
  const firstOwner = join(fixture.controller, "stores", admitted.storeID, "objective-owner", "owner.json")
  const otherOwner = join(fixture.controller, "stores", other.storeID, "objective-owner", "owner.json")
  const original = await readFile(firstOwner, "utf8")
  await writeFile(firstOwner, await readFile(otherOwner, "utf8"))
  await expect(fixture.client.resolve({ identity: who, binding })).rejects.toThrow(/store owner does not match/)
  const otherBinding = storeBinding(otherReceipt)
  expect((await fixture.client.resolve({ identity: otherWho, binding: otherBinding })).storeID).toBe(other.storeID)
  await writeFile(firstOwner, original)
  expect((await fixture.client.resolve({ identity: who, binding })).storeID).toBe(admitted.storeID)
}), 20_000)

test("refuses tampered and ambiguous maps through the service", () => serviceFixture(async fixture => {
  const [who, receipt] = [identity(), repository()]
  const binding = storeBinding(receipt)
  await fixture.client.admit({ identity: who, repository: receipt })
  const path = join(fixture.controller, "store-map.json")
  const originalText = await readFile(path, "utf8")
  type MapRecord = { sequence: number; entries: Record<string, unknown>[]; entriesSHA256: string }
  const record = JSON.parse(originalText) as MapRecord
  const first = record.entries[0]
  if (!first) throw new Error("Missing association")
  const altered = { ...first, storeID: crypto.randomUUID() }
  await writeFile(path, JSON.stringify({ ...record, entries: [altered] }))
  await expect(fixture.client.resolve({ identity: who, binding })).rejects.toThrow(/mapping digest changed/)
  const secondStore = await prepareStore(fixture.controller)
  const recorded = { identity: first.identity, binding: first.binding, storeID: secondStore, recordedAt: Number(first.recordedAt), replaces: null }
  const second = {
    ...first, ...recorded, state: "current", replacedBy: null,
    associationSHA256: digest(["objective-store-association-v1", recorded.identity, recorded.binding, recorded.storeID, recorded.recordedAt, recorded.replaces]),
  }
  const entries = [first, second]
  await writeFile(path, JSON.stringify({
    schemaVersion: 1, sequence: record.sequence, entries, entriesSHA256: envelope(record.sequence, entries),
  }))
  await expect(fixture.client.resolve({ identity: who, binding })).rejects.toThrow(/mapping is ambiguous/)
}), 20_000)

test("requires explicit authorized replacement and retains the prior association for audit", () => serviceFixture(async fixture => {
  const [who, receipt] = [identity(), repository()]
  const binding = storeBinding(receipt)
  const admitted = await fixture.client.admit({ identity: who, repository: receipt })
  const replacementID = await prepareStore(fixture.controller)
  await expect(fixture.client.replace({
    identity: who, binding, storeID: replacementID, authorization: { associationSHA256: digest("wrong") },
  })).rejects.toThrow(/replacement is not authorized/)
  const replaced = await fixture.client.replace({
    identity: who, binding, storeID: replacementID,
    authorization: { associationSHA256: admitted.associationSHA256 },
  })
  expect(replaced).toMatchObject({
    storeID: replacementID, priorAssociationSHA256: admitted.associationSHA256,
  })
  expect((await fixture.client.resolve({ identity: who, binding })).storeID).toBe(replacementID)
  const history = await fixture.client.associations()
  expect(history.sequence).toBe(2)
  expect(history.entries).toHaveLength(2)
  expect(history.entries[0]).toMatchObject({
    storeID: admitted.storeID, state: "replaced", replacedBy: replaced.associationSHA256,
  })
  expect(history.entries[1]).toMatchObject({
    storeID: replacementID, state: "current", replaces: admitted.associationSHA256, replacedBy: null,
  })
  await expect(fixture.client.replace({
    identity: who, binding, storeID: replacementID,
    authorization: { associationSHA256: admitted.associationSHA256 },
  })).rejects.toThrow(/replacement is not authorized/)
  expect((await fixture.client.associations()).sequence).toBe(2)
}), 20_000)

test("authenticated resolver uses only the service response and trusted store root", () => serviceFixture(async fixture => {
  const [who, receipt] = [identity(), repository()]
  const binding = storeBinding(receipt)
  const admitted = await fixture.client.admit({ identity: who, repository: receipt })
  const resolver = authenticatedObjectiveStoreResolver(fixture.controller, fixture.client)
  await expect(resolver.resolve(who, binding)).resolves.toEqual({
    storeID: admitted.storeID,
    directory: join(fixture.controller, "stores", admitted.storeID),
    associationSHA256: admitted.associationSHA256,
  })
  for (const change of [{ ownerHash: digest("other") }, { turnID: "turn_other" }, { tenantID: "other" }]) {
    await expect(resolver.resolve({ ...who, ...change }, binding)).rejects.toThrow(refused)
  }
  await expect(resolver.resolve(who, { ...binding, baseCommit: "b".repeat(40) })).rejects.toThrow(/mapping is absent/)

  const wrongToken = createObjectiveControllerClient({
    endpoint: fixture.service.endpoint, token: randomBytes(32).toString("base64url"),
  })
  const unauthorized = authenticatedObjectiveStoreResolver(fixture.controller, wrongToken)
  const failure = await unauthorized.resolve(who, binding).then(() => undefined, (error: unknown) => error)
  expect(failure).toBeInstanceOf(ObjectiveControllerStatusError)
  expect(failure).toMatchObject({ code: "status", status: 401 })

  const malformed = authenticatedObjectiveStoreResolver(fixture.controller, {
    resolve: async () => ({ storeID: admitted.storeID, associationSHA256: admitted.associationSHA256, directory: "/tmp/leak" }),
  })
  await expect(malformed.resolve(who, binding)).rejects.toThrow(/resolution response is malformed/)
  const traversal = authenticatedObjectiveStoreResolver(fixture.controller, {
    resolve: async () => ({ storeID: "../archive", associationSHA256: admitted.associationSHA256 }),
  })
  await expect(traversal.resolve(who, binding)).rejects.toThrow(/resolution response is malformed/)
  const ownerMarker = join(fixture.controller, "stores", admitted.storeID, "objective-owner", "owner.json")
  const original = await readFile(ownerMarker, "utf8")
  const other = await fixture.client.admit({ identity: identity(), repository: receipt })
  await writeFile(ownerMarker, await readFile(
    join(fixture.controller, "stores", other.storeID, "objective-owner", "owner.json"), "utf8"))
  await expect(resolver.resolve(who, binding)).rejects.toThrow(/store owner does not match/)
  await writeFile(ownerMarker, original)
  for (const invalid of [null, {}, { ...who, extra: true }]) {
    await expect(resolver.resolve(invalid, binding)).rejects.toThrow(/mapping input is malformed/)
  }
}), 20_000)

test("serializes concurrent authenticated admissions through the service", () => serviceFixture(async fixture => {
  const who = identity(), receipt = repository()
  const [left, right] = await Promise.all([
    fixture.client.admit({ identity: who, repository: receipt }),
    fixture.client.admit({ identity: who, repository: receipt }),
  ])
  expect([left.created, right.created].sort()).toEqual([false, true])
  expect(left.storeID).toBe(right.storeID)
  expect(left.associationSHA256).toBe(right.associationSHA256)
  expect((await fixture.client.associations()).sequence).toBe(1)
}), 30_000)

test("persists the keyed map across service restart and rotates with the previous key", async () => {
  const root = await mkdtemp(join(tmpdir(), "objective-controller-keyed-"))
  const controller = join(root, "controller")
  await mkdir(controller, { mode: 0o700 })
  const token = randomBytes(32).toString("base64url")
  const key1 = randomBytes(32).toString("base64url"), key2 = randomBytes(32).toString("base64url")
  const [who, receipt] = [identity(), repository()]
  const binding = storeBinding(receipt)
  const open = async (options: { integrityKey?: string; previousIntegrityKey?: string } = {}) => {
    const service = await startObjectiveControllerService({ controller, token, ...options })
    return { service, client: createObjectiveControllerClient({ endpoint: service.endpoint, token }) }
  }
  try {
    const first = await open({ integrityKey: key1 })
    let admitted: Awaited<ReturnType<typeof first.client.admit>> | undefined
    try {
      admitted = await first.client.admit({ identity: who, repository: receipt })
      expect(await first.client.resolve({ identity: who, binding })).toEqual({
        storeID: admitted.storeID, associationSHA256: admitted.associationSHA256,
      })
      expect(await readFile(join(controller, "store-map.json"), "utf8")).not.toContain(key1)
    } finally { await first.service.close() }
    if (!admitted) throw new Error("Keyed admission missing")
    const mapBefore = await readFile(join(controller, "store-map.json"), "utf8")

    const same = await open({ integrityKey: key1 })
    try {
      expect(await same.client.resolve({ identity: who, binding })).toEqual({
        storeID: admitted.storeID, associationSHA256: admitted.associationSHA256,
      })
      expect(await readFile(join(controller, "store-map.json"), "utf8")).toBe(mapBefore)
    } finally { await same.service.close() }

    const wrong = await open({ integrityKey: key2 })
    try {
      // The retryable 409 refusal carries only a bounded reason; no path or key reaches the wire.
      await expect(wrong.client.resolve({ identity: who, binding })).rejects.toMatchObject({
        code: "refusal", reason: "mapping integrity key does not match",
      })
    } finally { await wrong.service.close() }

    const unkeyed = await open()
    try {
      await expect(unkeyed.client.resolve({ identity: who, binding })).rejects.toMatchObject({
        code: "refusal", reason: "mapping requires integrity key",
      })
    } finally { await unkeyed.service.close() }

    const rotating = await open({ integrityKey: key2, previousIntegrityKey: key1 })
    try {
      expect(await rotating.client.resolve({ identity: who, binding })).toEqual({
        storeID: admitted.storeID, associationSHA256: admitted.associationSHA256,
      })
      const second = await rotating.client.admit({ identity: identity(), repository: receipt })
      expect(second.created).toBe(true)
      expect(await readFile(join(controller, "store-map.json"), "utf8")).not.toContain(key2)
    } finally { await rotating.service.close() }

    const rotated = await open({ integrityKey: key2 })
    try {
      expect((await rotated.client.associations()).sequence).toBe(2)
      expect((await rotated.client.resolve({ identity: who, binding })).storeID).toBe(admitted.storeID)
    } finally { await rotated.service.close() }

    const oldOnly = await open({ integrityKey: key1 })
    try {
      await expect(oldOnly.client.resolve({ identity: who, binding })).rejects.toMatchObject({
        code: "refusal", reason: "mapping integrity key does not match",
      })
    } finally { await oldOnly.service.close() }
  } finally { await rm(root, { recursive: true, force: true }) }
}, 30_000)

test("fresh reader process resolves through the authenticated controller and refuses unauthorized reads", () =>
  serviceFixture(async fixture => {
    const [who, receipt] = [identity(), repository()]
    const admitted = await fixture.client.admit({ identity: who, repository: receipt })
    const reader = await startObjectiveReaderProcess({
      root: fixture.controller, endpoint: fixture.service.endpoint, token: fixture.token,
    })
    try {
      const pid = await reader.open(who, receipt)
      expect(pid).not.toBe(process.pid)
    } finally { await reader.close() }

    const refused = await startObjectiveReaderProcess({
      root: fixture.controller, endpoint: fixture.service.endpoint, token: fixture.token,
    })
    try {
      await expect(refused.open({ ...who, ownerHash: digest("revoked-owner") }, receipt))
        .rejects.toThrow(/Objective store unavailable: mapping is absent/)
    } finally { await refused.close() }

    const unauthorized = await startObjectiveReaderProcess({
      root: fixture.controller, endpoint: fixture.service.endpoint, token: randomBytes(32).toString("base64url"),
    })
    try {
      await expect(unauthorized.open(who, receipt)).rejects.toThrow(/Objective controller request refused/)
    } finally { await unauthorized.close() }

    const associations = await fixture.client.associations()
    expect(associations.sequence).toBe(1)
    expect(associations.entries).toHaveLength(1)
    expect(associations.entries[0]?.storeID).toBe(admitted.storeID)
  }), 30_000)

function typedError(error: unknown): ObjectiveControllerError {
  expect(error).toBeInstanceOf(ObjectiveControllerError)
  if (!(error instanceof ObjectiveControllerError)) throw new Error("Expected typed controller error")
  return error
}

async function rejection(promise: Promise<unknown>): Promise<ObjectiveControllerError> {
  try { await promise }
  catch (error) { return typedError(error) }
  throw new Error("Expected controller rejection")
}

function thrown(run: () => unknown): ObjectiveControllerError {
  try { run() }
  catch (error) { return typedError(error) }
  throw new Error("Expected controller error")
}

test("refuses invalid controller service and client configuration", async () => {
  const root = await mkdtemp(join(tmpdir(), "objective-controller-config-"))
  try {
    for (const options of [
      { controller: "", token: "a".repeat(32) },
      { controller: root, token: "short" },
      { controller: root, token: "has space".repeat(5) },
      { controller: root, token: "a".repeat(32), port: -1 },
      { controller: root, token: "a".repeat(32), port: 70_000 },
      { controller: root, token: "a".repeat(32), integrityKey: "short" },
      { controller: root, token: "a".repeat(32), previousIntegrityKey: "b".repeat(32) },
    ]) {
      await expect(startObjectiveControllerService(options)).rejects.toThrow(/configuration is invalid/)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
  const endpoint = "http://127.0.0.1:4321/objective-store/v1/" + crypto.randomUUID()
  const cases = [
    { options: { endpoint: endpoint.replace("127.0.0.1", "example.test"), token: "a".repeat(32) }, code: "invalid_endpoint", field: "endpoint" },
    { options: { endpoint: endpoint.replace("http:", "https:"), token: "a".repeat(32) }, code: "invalid_endpoint", field: "endpoint" },
    { options: { endpoint, token: "short" }, code: "invalid_token", field: "token" },
    { options: { endpoint, token: "a".repeat(32), timeoutMs: 0 }, code: "invalid_timeout", field: "timeout" },
    { options: { endpoint, token: "a".repeat(32), timeoutMs: 30_001 }, code: "invalid_timeout", field: "timeout" },
  ] as const
  for (const testCase of cases) {
    const error = thrown(() => createObjectiveControllerClient(testCase.options))
    expect(error).toBeInstanceOf(ObjectiveControllerConfigurationError)
    expect(error).toMatchObject({ code: testCase.code, field: testCase.field })
  }
})

function fakeClient(responder: (url: string, init: Parameters<ObjectiveControllerFetch>[1]) => Promise<Response>,
  timeoutMs?: number) {
  const calls: Array<{ url: string; init: Parameters<ObjectiveControllerFetch>[1] }> = []
  const fetcher: ObjectiveControllerFetch = async (url, init) => {
    calls.push({ url, init })
    return responder(url, init)
  }
  const endpoint = "http://127.0.0.1:4321/objective-store/v1/" + crypto.randomUUID()
  const token = randomBytes(32).toString("base64url")
  const client = createObjectiveControllerClient({ endpoint, token, timeoutMs, fetcher })
  return { client, calls, endpoint, token }
}

const typedErrors = {
  transport: ObjectiveControllerTransportError,
  redirect: ObjectiveControllerRedirectError,
  status: ObjectiveControllerStatusError,
  malformed_response: ObjectiveControllerResponseError,
  oversized_response: ObjectiveControllerResponseError,
  refusal: ObjectiveControllerRefusalError,
} as const

test("client validates responses, bounds transfers and never retries", async () => {
  const json = (value: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(value), { status }))
  type Scenario = {
    responder: (url: string, init: Parameters<ObjectiveControllerFetch>[1]) => Promise<Response>
    expected: { code: ObjectiveControllerErrorCode; kind: keyof typeof typedErrors; status?: number; reason?: string }
  }
  const scenarios: Scenario[] = [
    { responder: () => Promise.reject(new TypeError("network")), expected: { code: "transport", kind: "transport" } },
    { responder: () => Promise.resolve(new Response("no", { status: 500 })), expected: { code: "status", kind: "status", status: 500 } },
    { responder: () => Promise.resolve(new Response("{}", { status: 302, headers: { location: "/other" } })), expected: { code: "redirect", kind: "redirect" } },
    { responder: () => json("not json"), expected: { code: "malformed_response", kind: "malformed_response" } },
    { responder: () => json({ sequence: 0, entries: [], extra: true }), expected: { code: "malformed_response", kind: "malformed_response" } },
    { responder: () => json({ message: "wrong refusal" }, 409), expected: { code: "malformed_response", kind: "malformed_response" } },
    { responder: () => json({ error: "mapping is absent" }, 409), expected: { code: "refusal", kind: "refusal", status: 409, reason: "mapping is absent" } },
    { responder: () => Promise.resolve(new Response("x".repeat(objectiveControllerMaxResponseBytes + 1))), expected: { code: "oversized_response", kind: "oversized_response" } },
  ]
  for (const scenario of scenarios) {
    const fake = fakeClient(scenario.responder)
    const error = await rejection(fake.client.associations())
    expect(error).toBeInstanceOf(typedErrors[scenario.expected.kind])
    expect(error).toMatchObject({
      code: scenario.expected.code,
      status: scenario.expected.status,
      reason: scenario.expected.reason,
    })
    expect(fake.calls).toHaveLength(1)
    expect(fake.calls[0]?.url).toBe(fake.endpoint + "/associations")
    expect(fake.calls[0]?.init.headers.authorization).toBe("Bearer " + fake.token)
    expect(fake.calls[0]?.init.headers["content-type"]).toBe("application/json")
    expect(fake.calls[0]?.init.redirect).toBe("manual")
  }
  const timed = fakeClient((_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(new Error("aborted")))
  }), 10)
  const timeout = await rejection(timed.client.associations())
  expect(timeout).toBeInstanceOf(ObjectiveControllerTimeoutError)
  expect(timeout.code).toBe("timeout")
  expect(timed.calls).toHaveLength(1)
  const stalled = fakeClient(() => new Promise<Response>(() => {}), 10)
  const bounded = await rejection(stalled.client.associations())
  expect(bounded).toBeInstanceOf(ObjectiveControllerTimeoutError)
  expect(bounded.code).toBe("timeout")
  const oversized = fakeClient(() => Promise.resolve(new Response("{}")))
  const tooLarge = await rejection(oversized.client.admit({
    identity: identity(), repository: { ...repository(), padding: "x".repeat(objectiveControllerMaxBodyBytes) },
  }))
  expect(tooLarge).toBeInstanceOf(ObjectiveControllerRequestError)
  expect(tooLarge.code).toBe("request_too_large")
  expect(oversized.calls).toHaveLength(0)
  const malformed = fakeClient(() => Promise.resolve(new Response("{}")))
  const circular: Record<string, unknown> = { key: "tenant:runtime:agent:bound:contract" }
  circular.self = circular
  const invalid = await rejection(malformed.client.admit({ identity: circular, repository: repository() }))
  expect(invalid).toBeInstanceOf(ObjectiveControllerRequestError)
  expect(invalid.code).toBe("invalid_request")
  expect(malformed.calls).toHaveLength(0)
  const successful = fakeClient(() => json({ sequence: 0, entries: [] }))
  expect(await successful.client.associations()).toEqual({ sequence: 0, entries: [] })
})
