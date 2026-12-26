// Synthetic reference record, fence and transaction helpers for Aboiteau PORT-3-FENCING-REFERENCE.
// Reference contract only; no production wiring, Cloudflare surface or authority claim.
import { createHash } from "node:crypto"
import { releaseUsageHold, reservationRetirementKey } from "../../../src/settings-reservations.ts"

export const FENCING_REFERENCE_LABEL = "synthetic-reference-only"
export const FENCING_SCHEMA_VERSION = 1

export class FencingRefusalError extends Error {
  constructor(code, message) {
    super(message)
    this.name = "FencingRefusalError"
    this.code = code
  }
}

export class StaleFenceError extends FencingRefusalError {
  constructor(message = "Fence token is stale; only the current durable owner generation may commit.") {
    super("FENCING_STALE_FENCE", message)
    this.name = "StaleFenceError"
  }
}

export class FencingPreconditionError extends FencingRefusalError {
  constructor(message = "Fenced transaction precondition failed.") {
    super("FENCING_PRECONDITION", message)
    this.name = "FencingPreconditionError"
  }
}

export class EffectConflictError extends FencingRefusalError {
  constructor(message = "Effect identity, request or completion conflicts with the committed record.") {
    super("FENCING_EFFECT_CONFLICT", message)
    this.name = "EffectConflictError"
  }
}

export class FencingFloorError extends FencingRefusalError {
  constructor(message = "Ledger generation is below the supplied activation floor.") {
    super("FENCING_FLOOR", message)
    this.name = "FencingFloorError"
  }
}

export class NoBlindResendError extends FencingRefusalError {
  constructor(message = "Dispatched or unknown effect cannot be resent without adapter proof.") {
    super("FENCING_NO_BLIND_RESEND", message)
    this.name = "NoBlindResendError"
  }
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function boundedString(value, name, max = 256) {
  if (typeof value !== "string" || value.length < 1 || value.length > max || value.includes("\0")) {
    throw new TypeError(name + " must be a nonempty bounded string")
  }
  return value
}

export function finiteNumber(value, name) {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new TypeError(name + " must be a finite number")
  return value
}

function cloneJson(value, name) {
  const serialized = JSON.stringify(value)
  if (serialized === undefined || Buffer.byteLength(serialized, "utf8") > 65536) {
    throw new TypeError(name + " must be bounded JSON")
  }
  return JSON.parse(serialized)
}

export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]"
  if (!isRecord(value)) throw new TypeError("Canonical JSON supports only plain records and arrays")
  return "{" + Object.keys(value).sort().map(key => JSON.stringify(key) + ":" + canonicalJson(value[key])).join(",") + "}"
}

export function digestValue(value) {
  return createHash("sha256").update(canonicalJson(value)).digest("hex")
}

function scopeHash(scope) {
  return createHash("sha256").update(scope).digest("hex")
}

function ownerStorageKey(scope) {
  return "fencing:v1:owner:" + scopeHash(scope)
}

function effectStoragePrefix(scope) {
  return "fencing:v1:effect:" + scopeHash(scope) + ":"
}

function effectStorageKey(scope, kind, operationID) {
  return effectStoragePrefix(scope) + createHash("sha256").update(operationID).digest("hex") + ":" + kind
}

function wakeStorageKey(scope, operationID) {
  return "fencing:v1:wake:" + scopeHash(scope) + ":" + createHash("sha256").update(operationID).digest("hex")
}

function conversationStorageKey(scope) {
  return "fencing:v1:conversation:" + scopeHash(scope)
}

function settingsStoragePrefix(scope) {
  return "settings:v1:" + scopeHash(scope) + ":"
}

export function normalizeScope(scope) {
  return boundedString(scope, "authority scope")
}

export function normalizeFence(fence) {
  if (!isRecord(fence)) throw new TypeError("Fence token is invalid")
  const scope = normalizeScope(fence.scope)
  if (!Number.isSafeInteger(fence.generation) || fence.generation < 1) {
    throw new TypeError("Fence generation must be a positive safe integer")
  }
  const ownerNonce = boundedString(fence.ownerNonce, "fence ownerNonce")
  return { scope, generation: fence.generation, ownerNonce }
}

export function normalizeIdentity(input) {
  if (!isRecord(input)) throw new TypeError("Effect identity is invalid")
  const kind = boundedString(input.kind, "effect kind", 64)
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(kind)) throw new TypeError("Effect kind is invalid")
  const operationID = boundedString(input.operationID, "effect operationID")
  return { kind, operationID }
}

export function normalizeOwner(raw, scope) {
  if (!isRecord(raw) || raw.schemaVersion !== FENCING_SCHEMA_VERSION || raw.scope !== scope ||
      !Number.isSafeInteger(raw.generation) || raw.generation < 1 ||
      typeof raw.ownerNonce !== "string" || raw.ownerNonce.length < 1 || raw.ownerNonce.length > 256 ||
      (raw.state !== "active" && raw.state !== "retired") ||
      !(raw.previousOwnerDigest === null ||
        (typeof raw.previousOwnerDigest === "string" && /^[0-9a-f]{64}$/.test(raw.previousOwnerDigest)))) {
    throw new Error("Fenced owner record is malformed")
  }
  return raw
}

function normalizeEffect(raw, scope, identity) {
  if (!isRecord(raw) || raw.schemaVersion !== FENCING_SCHEMA_VERSION || raw.scope !== scope ||
      raw.kind !== identity.kind || raw.operationID !== identity.operationID ||
      typeof raw.requestDigest !== "string" || !/^[0-9a-f]{64}$/.test(raw.requestDigest) ||
      typeof raw.idempotencyKey !== "string" || raw.idempotencyKey.length < 1 ||
      typeof raw.adapterTarget !== "string" || raw.adapterTarget.length < 1 ||
      !["intent", "dispatched", "committed", "unknown", "failed"].includes(raw.state) ||
      !isRecord(raw.fence)) {
    throw new Error("Fenced effect record is malformed")
  }
  return raw
}

function normalizeWake(raw, scope, operationID) {
  if (!isRecord(raw) || raw.schemaVersion !== FENCING_SCHEMA_VERSION || raw.scope !== scope ||
      raw.operationID !== operationID || !["pending", "unknown", "settled", "failed"].includes(raw.status)) {
    throw new Error("Fenced wake record is malformed")
  }
  return raw
}

export async function requireCurrent(tx, scope, fence) {
  if (fence.scope !== scope) throw new StaleFenceError("Fence scope is foreign to this authority.")
  const raw = await tx.get(ownerStorageKey(scope))
  if (raw === undefined) throw new StaleFenceError("No active owner generation exists for this scope.")
  const owner = normalizeOwner(raw, scope)
  if (owner.state !== "active" || owner.generation !== fence.generation || owner.ownerNonce !== fence.ownerNonce) {
    throw new StaleFenceError("Fence generation " + fence.generation + " is retired by generation " + owner.generation + ".")
  }
  return owner
}

export function settingsView(transaction, scope) {
  const prefix = settingsStoragePrefix(normalizeScope(scope))
  function databaseKey(key) {
    return prefix + boundedString(key, "settings key", 3800)
  }
  return {
    async get(key) {
      return transaction.get(databaseKey(key))
    },
    async put(key, value) {
      return transaction.put(databaseKey(key), value)
    },
    async delete(key) {
      return transaction.delete(databaseKey(key))
    },
    async list(options = {}) {
      const rawPrefix = options.prefix ?? ""
      if (typeof rawPrefix !== "string" || rawPrefix.length > 3800 || rawPrefix.includes("\0")) {
        throw new TypeError("Settings list prefix is invalid")
      }
      const limit = options.limit ?? 256
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
        throw new RangeError("Settings list limit must be between 1 and 1000")
      }
      const rows = await transaction.list({ prefix: prefix + rawPrefix, limit })
      const result = new Map()
      for (const [key, value] of rows) {
        if (!key.startsWith(prefix)) throw new Error("Settings scope check failed")
        result.set(key.slice(prefix.length), value)
      }
      return result
    },
  }
}

export async function listScopeEffects(tx, scope) {
  const prefix = effectStoragePrefix(scope)
  const rows = await tx.list({ prefix, limit: 1000 })
  if (rows.size >= 1000) throw new Error("Fenced effect inventory exceeds the reference limit")
  const effects = []
  for (const [key, raw] of rows) {
    if (!isRecord(raw) || raw.schemaVersion !== FENCING_SCHEMA_VERSION || raw.scope !== scope || raw.kind === undefined) {
      throw new Error("Fenced effect row is malformed: " + key)
    }
    const identity = normalizeIdentity({ kind: raw.kind, operationID: raw.operationID })
    effects.push(normalizeEffect(raw, scope, identity))
  }
  return effects.sort((left, right) => {
    const byOperation = left.operationID.localeCompare(right.operationID)
    return byOperation || left.kind.localeCompare(right.kind)
  })
}

export async function listEffectsForOperation(tx, scope, operationID) {
  const all = await listScopeEffects(tx, scope)
  return all.filter(effect => effect.operationID === operationID)
}

async function readEffectFromTx(tx, scope, identity) {
  const raw = await tx.get(effectStorageKey(scope, identity.kind, identity.operationID))
  return raw === undefined ? undefined : normalizeEffect(raw, scope, identity)
}

async function refreshWake(tx, scope, operationID, now = Date.now()) {
  const key = wakeStorageKey(scope, operationID)
  const raw = await tx.get(key)
  if (raw === undefined) return undefined
  const wake = normalizeWake(raw, scope, operationID)
  const effects = await listEffectsForOperation(tx, scope, operationID)
  let status = wake.status
  if (effects.length > 0) {
    if (effects.every(effect => effect.state === "committed")) status = "settled"
    else if (effects.every(effect => effect.state === "failed")) status = "failed"
    else if (effects.some(effect => effect.state === "dispatched" || effect.state === "unknown")) status = "unknown"
    else status = "pending"
  }
  if (status === wake.status) return wake
  const next = { ...wake, status, updatedAt: now }
  await tx.put(key, next)
  return next
}

export async function putWake(tx, scope, operationID, status, fenceToken, now = Date.now()) {
  const normalizedScope = normalizeScope(scope)
  const token = normalizeFence(fenceToken)
  await requireCurrent(tx, normalizedScope, token)
  const id = boundedString(operationID, "wake operationID")
  if (!["pending", "unknown", "settled", "failed"].includes(status)) throw new TypeError("Wake status is invalid")
  const wake = {
    schemaVersion: FENCING_SCHEMA_VERSION, scope: normalizedScope, operationID: id, status,
    fence: token, updatedAt: finiteNumber(now, "now"),
  }
  await tx.put(wakeStorageKey(normalizedScope, id), wake)
  return wake
}

export async function readWake(tx, scope, operationID) {
  const id = boundedString(operationID, "wake operationID")
  const raw = await tx.get(wakeStorageKey(normalizeScope(scope), id))
  return raw === undefined ? undefined : normalizeWake(raw, normalizeScope(scope), id)
}

export async function putConversationState(tx, scope, fenceToken, state, now = Date.now()) {
  const normalizedScope = normalizeScope(scope)
  const token = normalizeFence(fenceToken)
  await requireCurrent(tx, normalizedScope, token)
  const nextState = cloneJson(state, "conversation state")
  const key = conversationStorageKey(normalizedScope)
  const current = await tx.get(key)
  if (isRecord(current) && canonicalJson(current.state) === canonicalJson(nextState)) return { state: current, changed: false }
  const record = {
    schemaVersion: FENCING_SCHEMA_VERSION, scope: normalizedScope, state: nextState,
    fence: token, updatedAt: finiteNumber(now, "now"),
  }
  await tx.put(key, record)
  return { state: record, changed: true }
}

export async function readConversationState(tx, scope) {
  const raw = await tx.get(conversationStorageKey(normalizeScope(scope)))
  if (raw === undefined) return undefined
  if (!isRecord(raw) || raw.schemaVersion !== FENCING_SCHEMA_VERSION || raw.scope !== scope || !isRecord(raw.state)) {
    throw new Error("Fenced conversation state is malformed")
  }
  return raw
}

function workspaceEditDataForStorage(data) {
  if (typeof data === "string") return data
  if (data instanceof Uint8Array) return { encoding: "base64", data: Buffer.from(data).toString("base64") }
  if (Array.isArray(data) && data.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255)) {
    return { encoding: "base64", data: Buffer.from(data).toString("base64") }
  }
  if (isRecord(data)) {
    if (data.encoding === "base64" && typeof data.data === "string") return { encoding: "base64", data: data.data }
    if (data.type === "Buffer" && Array.isArray(data.data) &&
        data.data.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255)) {
      return { encoding: "base64", data: Buffer.from(data.data).toString("base64") }
    }
  }
  throw new TypeError("Workspace edit data must be a string, Uint8Array, Buffer or byte array")
}

function normalizeWorkspaceEditRequest(request) {
  if (!isRecord(request) || !Array.isArray(request.edits)) return request
  return {
    ...request,
    edits: request.edits.map(edit => {
      if (!isRecord(edit) || typeof edit.path !== "string") throw new TypeError("Workspace edit path is required")
      if (edit.delete === true) return { path: edit.path, delete: true }
      if (edit.executable !== undefined && typeof edit.executable !== "boolean") {
        throw new TypeError("Workspace edit executable must be boolean")
      }
      return {
        path: edit.path, data: workspaceEditDataForStorage(edit.data),
        ...(edit.executable === undefined ? {} : { executable: edit.executable }),
      }
    }),
  }
}

export async function putEffectIntent(tx, scope, fenceToken, input, now = Date.now()) {
  const normalizedScope = normalizeScope(scope)
  const token = normalizeFence(fenceToken)
  await requireCurrent(tx, normalizedScope, token)
  const identity = normalizeIdentity(input)
  const rawRequest = identity.kind === "workspace-edit" ? normalizeWorkspaceEditRequest(input.request) : input.request
  const request = cloneJson(rawRequest === undefined ? null : rawRequest, "effect request")
  const requestDigest = digestValue(request)
  const idempotencyKey = boundedString(
    input.idempotencyKey ?? token.scope + ":" + identity.kind + ":" + identity.operationID,
    "effect idempotencyKey", 512,
  )
  const adapterTarget = boundedString(input.adapterTarget ?? identity.kind, "effect adapterTarget")
  const lookup = input.lookup === undefined || input.lookup === null ? null : cloneJson(input.lookup, "effect lookup")
  const key = effectStorageKey(normalizedScope, identity.kind, identity.operationID)
  const existingRaw = await tx.get(key)
  if (existingRaw !== undefined) {
    const existing = normalizeEffect(existingRaw, normalizedScope, identity)
    if (existing.requestDigest !== requestDigest || existing.idempotencyKey !== idempotencyKey ||
        existing.adapterTarget !== adapterTarget || digestValue(existing.lookup ?? null) !== digestValue(lookup)) {
      throw new EffectConflictError("Effect identity was reused with different request or adapter intent.")
    }
    return { effect: existing, changed: false }
  }
  const record = {
    schemaVersion: FENCING_SCHEMA_VERSION, scope: normalizedScope, kind: identity.kind, operationID: identity.operationID,
    request, requestDigest, idempotencyKey, adapterTarget, lookup, fence: token, state: "intent",
    createdAt: finiteNumber(now, "now"), updatedAt: finiteNumber(now, "now"),
  }
  await tx.put(key, record)
  return { effect: record, changed: true }
}

export async function putEffectDispatched(tx, scope, fenceToken, identityInput, now = Date.now()) {
  const normalizedScope = normalizeScope(scope)
  const token = normalizeFence(fenceToken)
  await requireCurrent(tx, normalizedScope, token)
  const identity = normalizeIdentity(identityInput)
  const effect = await readEffectFromTx(tx, normalizedScope, identity)
  if (!effect) throw new FencingPreconditionError("Effect intent is missing before dispatch.")
  if (effect.state !== "intent") return { effect, changed: false, dispatched: false }
  const next = { ...effect, state: "dispatched", dispatchedAt: finiteNumber(now, "now"), updatedAt: finiteNumber(now, "now") }
  await tx.put(effectStorageKey(normalizedScope, identity.kind, identity.operationID), next)
  await refreshWake(tx, normalizedScope, identity.operationID, now)
  return { effect: next, changed: true, dispatched: true }
}

export async function putEffectCompleted(tx, scope, fenceToken, identityInput, completion, now = Date.now()) {
  const normalizedScope = normalizeScope(scope)
  const token = normalizeFence(fenceToken)
  await requireCurrent(tx, normalizedScope, token)
  const identity = normalizeIdentity(identityInput)
  const effect = await readEffectFromTx(tx, normalizedScope, identity)
  if (!effect) throw new FencingPreconditionError("Effect intent is missing before completion.")
  const input = isRecord(completion) ? completion : {}
  const result = cloneJson(input.result === undefined ? null : input.result, "effect result")
  const resultDigest = digestValue(result)
  if (effect.state === "failed") throw new EffectConflictError("A proved-not-accepted effect cannot be committed.")
  if (effect.state === "committed") {
    if (effect.resultDigest !== resultDigest) throw new EffectConflictError("Committed effect result differs.")
    return { effect, changed: false }
  }
  if (effect.state === "intent") {
    throw new FencingPreconditionError("Effect dispatch marker is missing before completion.")
  }
  const evidence = input.evidence === undefined ? null : cloneJson(input.evidence, "effect evidence")
  const reconciledBy = token.generation !== effect.fence.generation || token.ownerNonce !== effect.fence.ownerNonce
    ? token : undefined
  const next = {
    ...effect, state: "committed", result, resultDigest, evidence,
    completedAt: finiteNumber(now, "now"), updatedAt: finiteNumber(now, "now"),
    ...(reconciledBy ? { reconciledBy } : {}),
  }
  await tx.put(effectStorageKey(normalizedScope, identity.kind, identity.operationID), next)
  await refreshWake(tx, normalizedScope, identity.operationID, now)
  return { effect: next, changed: true }
}

export async function putEffectFailed(tx, scope, fenceToken, identityInput, failure, now = Date.now()) {
  const normalizedScope = normalizeScope(scope)
  const token = normalizeFence(fenceToken)
  await requireCurrent(tx, normalizedScope, token)
  const identity = normalizeIdentity(identityInput)
  const effect = await readEffectFromTx(tx, normalizedScope, identity)
  if (!effect) throw new FencingPreconditionError("Effect intent is missing before failure.")
  const failureRecord = cloneJson(failure, "effect failure")
  const failureDigest = digestValue(failureRecord)
  if (effect.state === "committed") throw new EffectConflictError("A committed effect cannot be failed.")
  if (effect.state === "failed") {
    if (effect.failureDigest !== failureDigest) throw new EffectConflictError("Failed effect proof differs.")
    return { effect, changed: false }
  }
  const reconciledBy = token.generation !== effect.fence.generation || token.ownerNonce !== effect.fence.ownerNonce
    ? token : undefined
  const next = {
    ...effect, state: "failed", failure: failureRecord, failureDigest,
    failedAt: finiteNumber(now, "now"), updatedAt: finiteNumber(now, "now"),
    ...(reconciledBy ? { reconciledBy } : {}),
  }
  await tx.put(effectStorageKey(normalizedScope, identity.kind, identity.operationID), next)
  await refreshWake(tx, normalizedScope, identity.operationID, now)
  return { effect: next, changed: true }
}

export async function putEffectUnknown(tx, scope, fenceToken, identityInput, reason, now = Date.now()) {
  const normalizedScope = normalizeScope(scope)
  const token = normalizeFence(fenceToken)
  await requireCurrent(tx, normalizedScope, token)
  const identity = normalizeIdentity(identityInput)
  const effect = await readEffectFromTx(tx, normalizedScope, identity)
  if (!effect) throw new FencingPreconditionError("Effect intent is missing before marking unknown.")
  const unknownReason = boundedString(reason, "unknown reason", 512)
  if (effect.state === "committed" || effect.state === "failed" || effect.state === "intent") {
    return { effect, changed: false }
  }
  if (effect.state === "unknown" && effect.unknownReason === unknownReason) return { effect, changed: false }
  const next = { ...effect, state: "unknown", unknownReason, updatedAt: finiteNumber(now, "now") }
  await tx.put(effectStorageKey(normalizedScope, identity.kind, identity.operationID), next)
  await refreshWake(tx, normalizedScope, identity.operationID, now)
  return { effect: next, changed: true }
}

export async function settleOperationHold(tx, scope, fenceToken, input, now = Date.now()) {
  const normalizedScope = normalizeScope(scope)
  const token = normalizeFence(fenceToken)
  await requireCurrent(tx, normalizedScope, token)
  const operationID = boundedString(input.operationID, "operationID")
  const conversationID = boundedString(input.conversationID, "conversationID")
  const effects = await listEffectsForOperation(tx, normalizedScope, operationID)
  if (effects.length === 0) return { retirement: null }
  const allCommitted = effects.every(effect => effect.state === "committed")
  const allProvedNotAccepted = effects.every(effect => effect.state === "failed" && effect.failure?.provedNotAccepted === true)
  if (!allCommitted && !allProvedNotAccepted) return { retirement: null }
  if (allCommitted && !effects.some(effect => effect.kind === "usage")) return { retirement: null }
  const settings = settingsView(tx, normalizedScope)
  const hold = await settings.get("reservation:" + conversationID)
  if (!isRecord(hold)) {
    const retirement = await settings.get(reservationRetirementKey(conversationID, operationID))
    return { retirement: isRecord(retirement) ? retirement : null }
  }
  if (hold.conversationID !== conversationID || hold.reservationID !== operationID || typeof hold.date !== "string") {
    return { retirement: null }
  }
  const released = await releaseUsageHold(settings, {
    conversationID, reservationID: operationID, date: hold.date, now: finiteNumber(now, "now"),
  })
  return { retirement: released.kind === "released" ? released.retirement : null }
}

export function buildOperationReceipt(operationID, conversationID, effects, retirement) {
  const sorted = [...effects].sort((left, right) => left.kind.localeCompare(right.kind))
  return {
    label: FENCING_REFERENCE_LABEL,
    operationID,
    conversationID,
    date: retirement?.date ?? null,
    settled: sorted.length > 0 && sorted.every(effect => effect.state === "committed"),
    effects: sorted.map(effect => ({
      kind: effect.kind, operationID: effect.operationID, state: effect.state,
      result: effect.result ?? null, resultDigest: effect.resultDigest ?? null, fence: effect.fence,
      ...(effect.reconciledBy ? { reconciledBy: effect.reconciledBy } : {}),
    })),
    retirement: retirement ?? null,
  }
}

export function operationStateFromEffects(operationID, effects) {
  if (effects.length > 0 && effects.every(effect => effect.state === "committed")) {
    return { phase: "idle", operationID, settled: true }
  }
  if (effects.length > 0 && effects.every(effect => effect.state === "failed")) {
    return { phase: "failed", operationID, settled: false }
  }
  if (effects.some(effect => effect.state === "dispatched" || effect.state === "unknown")) {
    return { phase: "unknown", operationID, settled: false }
  }
  return { phase: "running", operationID, settled: false }
}

export { ownerStorageKey, effectStorageKey, settingsStoragePrefix, wakeStorageKey, conversationStorageKey }
