// Synthetic fixture/reference fenced authority for Aboiteau PORT-3-FENCING-REFERENCE.
// Reference contract only: no production runtime wiring, Cloudflare/DO/D1/R2 surface,
// schema migration, default change, gate transition or authority claim.
import {
  openStandaloneWorkspaceLedger, provisionStandaloneWorkspaceLedger,
} from "../../../scripts/standalone-workspace-ledger.ts"
import { handleSettingsAccountingRequest, handleSettingsUsageRequest } from "../../../src/settings-usage-ledger.ts"
import { reservationRetirementKey, reserveUsageHold } from "../../../src/settings-reservations.ts"
import {
  FENCING_REFERENCE_LABEL, FENCING_SCHEMA_VERSION, FencingFloorError,
  FencingPreconditionError, FencingRefusalError, StaleFenceError, boundedString, buildOperationReceipt,
  conversationStorageKey, digestValue, effectStorageKey, finiteNumber, listEffectsForOperation,
  listScopeEffects, normalizeFence, normalizeIdentity, normalizeOwner, normalizeScope, operationStateFromEffects,
  ownerStorageKey, putConversationState, putEffectCompleted, putEffectDispatched, putEffectFailed,
  putEffectIntent, putEffectUnknown, putWake, readConversationState, readWake, requireCurrent, settingsStoragePrefix,
  settingsView, settleOperationHold, wakeStorageKey,
} from "./fencing-reference-records.mjs"

export {
  EffectConflictError, FENCING_REFERENCE_LABEL, FENCING_SCHEMA_VERSION, FencingFloorError,
  FencingPreconditionError, FencingRefusalError, NoBlindResendError, StaleFenceError, boundedString,
  buildOperationReceipt, canonicalJson, digestValue, finiteNumber, listEffectsForOperation,
  operationStateFromEffects, putConversationState, putEffectCompleted, putEffectDispatched, putEffectFailed,
  putEffectIntent, putEffectUnknown, putWake, readConversationState, readWake, settingsView, settleOperationHold,
} from "./fencing-reference-records.mjs"

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function createAuthority(ledger, scope) {
  const normalizedScope = normalizeScope(scope)

  async function claimOwner(input) {
    if (!isRecord(input)) throw new TypeError("Owner claim input is required")
    const ownerNonce = boundedString(input.ownerNonce, "ownerNonce")
    const expectedGeneration = input.expectedGeneration
    if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0) {
      throw new TypeError("expectedGeneration must be a nonnegative safe integer")
    }
    const minimum = input.expectedMinimumGeneration
    if (minimum !== undefined && (!Number.isSafeInteger(minimum) || minimum < 1)) {
      throw new TypeError("expectedMinimumGeneration must be a positive safe integer")
    }
    const now = finiteNumber(input.now ?? Date.now(), "now")
    return ledger.transaction(async tx => {
      const key = ownerStorageKey(normalizedScope)
      const raw = await tx.get(key)
      const current = raw === undefined ? undefined : normalizeOwner(raw, normalizedScope)
      const currentGeneration = current?.generation ?? 0
      if (minimum !== undefined && currentGeneration < minimum) {
        throw new FencingFloorError("Ledger generation " + currentGeneration + " is below expected floor " + minimum + ".")
      }
      if (currentGeneration !== expectedGeneration) {
        throw new StaleFenceError("Owner generation changed; expected " + expectedGeneration + ", found " + currentGeneration + ".")
      }
      const generation = currentGeneration + 1
      if (!Number.isSafeInteger(generation)) throw new FencingRefusalError("FENCING_GENERATION_EXHAUSTED", "Owner generation exhausted.")
      const owner = {
        schemaVersion: FENCING_SCHEMA_VERSION, scope: normalizedScope, generation, ownerNonce, state: "active",
        previousOwnerDigest: current ? digestValue(current) : null, allocatedAt: now,
      }
      await tx.put(key, owner)
      return owner
    })
  }

  function read(callback) {
    if (typeof callback !== "function") throw new TypeError("Read callback is required")
    return ledger.transaction(async tx => callback({
      get: key => tx.get(key),
      list: options => tx.list(options),
    }))
  }

  async function readOwner() {
    return read(async tx => {
      const raw = await tx.get(ownerStorageKey(normalizedScope))
      return raw === undefined ? null : normalizeOwner(raw, normalizedScope)
    })
  }

  async function assertFence(fence) {
    const token = normalizeFence(fence)
    await ledger.transaction(async tx => { await requireCurrent(tx, normalizedScope, token) })
    return token
  }

  function commit(fence, callback, options = {}) {
    const token = normalizeFence(fence)
    if (typeof callback !== "function") throw new TypeError("Fenced commit callback is required")
    const precondition = options.precondition
    if (precondition !== undefined && typeof precondition !== "function") {
      throw new TypeError("Fenced precondition must be a function")
    }
    return ledger.transaction(async tx => {
      const owner = await requireCurrent(tx, normalizedScope, token)
      if (precondition) {
        const decision = await precondition(tx, { owner, scope: normalizedScope })
        if (decision === false) throw new FencingPreconditionError("Fenced transaction precondition returned false.")
      }
      return callback(tx, { owner, scope: normalizedScope })
    })
  }

  async function intentEffect(fence, input, options = {}) {
    const now = finiteNumber(options.now ?? Date.now(), "now")
    return commit(fence, tx => putEffectIntent(tx, normalizedScope, fence, input, now), options)
  }

  async function markDispatched(fence, identity, options = {}) {
    const now = finiteNumber(options.now ?? Date.now(), "now")
    return commit(fence, tx => putEffectDispatched(tx, normalizedScope, fence, identity, now), options)
  }

  async function completeEffect(fence, identity, completion, options = {}) {
    const now = finiteNumber(options.now ?? Date.now(), "now")
    return commit(fence, async (tx, context) => {
      const result = await putEffectCompleted(tx, normalizedScope, fence, identity, completion, now)
      if (options.finalize) await options.finalize(tx, { ...context, result })
      return result
    }, options)
  }

  async function recordFailedEffect(fence, identity, failure, options = {}) {
    const now = finiteNumber(options.now ?? Date.now(), "now")
    return commit(fence, tx => putEffectFailed(tx, normalizedScope, fence, identity, failure, now), options)
  }

  async function listEffects() {
    return read(tx => listScopeEffects(tx, normalizedScope))
  }

  async function listOperationEffects(operationID) {
    const id = boundedString(operationID, "operationID")
    return read(tx => listEffectsForOperation(tx, normalizedScope, id))
  }

  async function getEffect(kind, operationID) {
    const identity = normalizeIdentity({ kind, operationID })
    return read(async tx => {
      const raw = await tx.get(effectStorageKey(normalizedScope, identity.kind, identity.operationID))
      return raw === undefined ? null : raw
    })
  }

  async function getWake(operationID) {
    const id = boundedString(operationID, "operationID")
    const raw = await read(tx => tx.get(wakeStorageKey(normalizedScope, id)))
    return raw === undefined ? null : raw
  }

  async function getConversationState() {
    return read(async tx => {
      const raw = await tx.get(conversationStorageKey(normalizedScope))
      return raw?.state ?? null
    })
  }

  async function settingsRequest(fence, request, defaults = {}) {
    const token = normalizeFence(fence)
    if (!(request instanceof Request)) throw new TypeError("Settings adapter expects a Request")
    return ledger.transaction(async tx => {
      await requireCurrent(tx, normalizedScope, token)
      const response = await handleSettingsAccountingRequest(request, {
        transaction: callback => callback(settingsView(tx, normalizedScope)),
      }, defaults)
      if (!response) throw new FencingRefusalError("FENCING_SETTINGS_ROUTE", "Settings route is outside the reference adapter.")
      return response
    })
  }

  async function settingsSnapshot(conversationID, reservationID) {
    const id = boundedString(conversationID, "conversationID")
    const reservation = reservationID === undefined ? null : boundedString(reservationID, "reservationID")
    const url = "https://settings/usage/cutover?conversationID=" + encodeURIComponent(id) +
      (reservation === null ? "" : "&reservationID=" + encodeURIComponent(reservation))
    return read(async tx => {
      const response = await handleSettingsUsageRequest(new Request(url), {
        transaction: callback => callback(settingsView(tx, normalizedScope)),
      })
      if (!response) throw new FencingRefusalError("FENCING_SETTINGS_ROUTE", "Settings read route is unavailable.")
      return response.json()
    })
  }

  async function readSettingsRows() {
    const prefix = settingsStoragePrefix(normalizedScope)
    return read(async tx => {
      const rows = await tx.list({ prefix, limit: 1000 })
      const result = new Map()
      for (const [key, value] of rows) {
        if (!key.startsWith(prefix)) throw new Error("Settings scope check failed")
        result.set(key.slice(prefix.length), value)
      }
      return result
    })
  }

  async function readOperationReceipt(operationID, conversationID) {
    const id = boundedString(operationID, "operationID")
    const conversation = boundedString(conversationID, "conversationID")
    return read(async tx => {
      const effects = await listEffectsForOperation(tx, normalizedScope, id)
      const settings = settingsView(tx, normalizedScope)
      const retirement = await settings.get(reservationRetirementKey(conversation, id))
      return buildOperationReceipt(id, conversation, effects, isRecord(retirement) ? retirement : null)
    })
  }

  return {
    scope: normalizedScope, label: FENCING_REFERENCE_LABEL, schemaVersion: FENCING_SCHEMA_VERSION,
    claimOwner, readOwner, assertFence, commit, transaction: commit, read,
    intentEffect, markDispatched, completeEffect, recordFailedEffect,
    listEffects, listOperationEffects, getEffect, getWake, getConversationState,
    settingsRequest, settingsSnapshot, readSettingsRows, readOperationReceipt,
    close: () => ledger.close(),
  }
}

export function provisionFencedAuthority(directory) {
  return provisionStandaloneWorkspaceLedger(directory, { ownership: "unmanaged" })
}

export async function openFencedAuthority(directory, options = {}) {
  const scope = normalizeScope(options.scope)
  const minimum = options.expectedMinimumGeneration
  if (minimum !== undefined && (!Number.isSafeInteger(minimum) || minimum < 1)) {
    throw new TypeError("expectedMinimumGeneration must be a positive safe integer")
  }
  const ledger = await openStandaloneWorkspaceLedger(directory, { ownership: "unmanaged" })
  const authority = createAuthority(ledger, scope)
  if (minimum !== undefined) {
    try {
      const owner = await authority.readOwner()
      const generation = owner?.generation ?? 0
      if (generation < minimum) {
        throw new FencingFloorError("Ledger generation " + generation + " is below expected floor " + minimum + ".")
      }
    } catch (error) {
      await ledger.close()
      throw error
    }
  }
  return authority
}

export async function beginOperation(authority, fence, input) {
  const token = normalizeFence(fence)
  if (!isRecord(input)) throw new TypeError("Operation input is required")
  const conversationID = boundedString(input.conversationID, "conversationID")
  const reservationID = boundedString(input.reservationID, "reservationID")
  const costUSD = finiteNumber(input.costUSD, "costUSD")
  const budgetUSD = finiteNumber(input.budgetUSD, "budgetUSD")
  const now = finiteNumber(input.now ?? Date.now(), "now")
  if (!Array.isArray(input.effects) || input.effects.length < 1 || input.effects.length > 32) {
    throw new TypeError("Operation effects must be a bounded nonempty array")
  }
  return authority.commit(token, async tx => {
    const settings = settingsView(tx, authority.scope)
    const granted = await reserveUsageHold(settings, { conversationID, reservationID, costUSD, budgetUSD, now })
    if (granted.kind !== "granted") {
      throw new FencingPreconditionError("Settings reservation was not granted: " + granted.kind)
    }
    const effects = []
    for (const effect of input.effects) {
      if (!isRecord(effect)) throw new TypeError("Operation effect input is invalid")
      const identity = normalizeIdentity({ kind: effect.kind, operationID: effect.operationID ?? reservationID })
      const written = await putEffectIntent(tx, authority.scope, token, {
        ...effect, kind: identity.kind, operationID: identity.operationID,
      }, now)
      effects.push(written.effect)
    }
    if (input.wake !== false && await readWake(tx, authority.scope, reservationID) === undefined) {
      await putWake(tx, authority.scope, reservationID, "pending", token, now)
    }
    let state
    if (input.state === false) state = undefined
    else if (input.state === undefined) {
      state = { phase: "running", operationID: reservationID, sessionID: input.sessionID ?? null, reservationID }
    } else if (isRecord(input.state)) state = input.state
    else throw new TypeError("Operation state must be a record or false")
    if (state) await putConversationState(tx, authority.scope, token, state, now)
    return { label: FENCING_REFERENCE_LABEL, granted, effects }
  })
}

export async function startupSweep(authority, fence, adapters = {}) {
  const token = normalizeFence(fence)
  await authority.assertFence(token)
  const effects = await authority.listEffects()
  const entries = []
  for (const effect of effects) {
    const adapter = isRecord(adapters) ? adapters[effect.kind] : undefined
    const capabilities = adapter?.capabilities ?? {}
    let classification
    let observation = null
    if (effect.state === "committed") classification = "committed"
    else if (effect.state === "failed") classification = "failed"
    else if (effect.state === "intent") {
      classification = capabilities.provesNotStarted === true ? "not-started" : "unknown"
    } else if (typeof adapter?.readback === "function") {
      try {
        observation = await adapter.readback(effect)
      } catch {
        observation = { status: "unknown", reason: "readback_failed" }
      }
      if (observation?.status === "committed" && observation.requestDigest === effect.requestDigest &&
          Object.hasOwn(observation, "result")) classification = "committed-remote"
      else if (observation?.status === "not-found" && capabilities.provesNotStarted === true) classification = "not-started"
      else classification = "unknown"
    } else classification = "unknown"
    entries.push({
      kind: effect.kind, operationID: effect.operationID, state: effect.state,
      originGeneration: effect.fence.generation, classification, observation,
    })
  }
  const counts = { total: entries.length, committed: 0, notStarted: 0, unknown: 0, failed: 0 }
  for (const entry of entries) {
    if (entry.classification === "committed" || entry.classification === "committed-remote") counts.committed++
    else if (entry.classification === "not-started") counts.notStarted++
    else if (entry.classification === "failed") counts.failed++
    else counts.unknown++
  }
  return { label: FENCING_REFERENCE_LABEL, fence: token, entries, counts }
}

export async function reconcileOperation(authority, fence, adapters, input) {
  const token = normalizeFence(fence)
  if (!isRecord(input)) throw new TypeError("Reconcile input is required")
  const operationID = boundedString(input.operationID, "operationID")
  const conversationID = input.conversationID === undefined ? null : boundedString(input.conversationID, "conversationID")
  const now = finiteNumber(input.now ?? Date.now(), "now")
  await authority.assertFence(token)
  const initial = await authority.listOperationEffects(operationID)
  const observations = new Map()
  for (const effect of initial) {
    if (effect.state !== "dispatched" && effect.state !== "unknown") continue
    const adapter = isRecord(adapters) ? adapters[effect.kind] : undefined
    if (typeof adapter?.readback !== "function") {
      observations.set(effect.kind, { status: "unknown", reason: "no adapter readback" })
      continue
    }
    try {
      observations.set(effect.kind, await adapter.readback(effect))
    } catch {
      observations.set(effect.kind, { status: "unknown", reason: "readback_failed" })
    }
  }
  return authority.commit(token, async tx => {
    const changes = []
    const before = await listEffectsForOperation(tx, authority.scope, operationID)
    for (const effect of before) {
      if (effect.state !== "dispatched" && effect.state !== "unknown") continue
      const identity = { kind: effect.kind, operationID: effect.operationID }
      const adapter = isRecord(adapters) ? adapters[effect.kind] : undefined
      const observation = observations.get(effect.kind)
      let result
      if (observation?.status === "committed" && observation.requestDigest === effect.requestDigest &&
          Object.hasOwn(observation, "result")) {
        result = await putEffectCompleted(tx, authority.scope, token, identity, {
          result: observation.result,
          evidence: observation.evidence ?? { source: "readback", kind: effect.kind },
        }, now)
      } else if (observation?.status === "not-found" && adapter?.capabilities?.provesNotStarted === true) {
        result = await putEffectFailed(tx, authority.scope, token, identity, {
          provedNotAccepted: true, kind: effect.kind, reason: "adapter readback proved not started",
        }, now)
      } else {
        const reason = typeof observation?.reason === "string" ? observation.reason
          : observation?.status === "committed" ? "readback request digest mismatch" : "adapter readback unresolved"
        result = await putEffectUnknown(tx, authority.scope, token, identity, reason, now)
      }
      if (result.changed) changes.push({ kind: effect.kind, operationID: effect.operationID, state: result.effect.state })
    }
    const after = await listEffectsForOperation(tx, authority.scope, operationID)
    const allCommitted = after.length > 0 && after.every(effect => effect.state === "committed")
    let retirement = null
    if (allCommitted && conversationID !== null) {
      const settled = await settleOperationHold(tx, authority.scope, token, { operationID, conversationID }, now)
      retirement = settled.retirement
    }
    const currentState = await readConversationState(tx, authority.scope)
    if (currentState && currentState.state?.operationID === operationID) {
      const nextState = operationStateFromEffects(operationID, after)
      await putConversationState(tx, authority.scope, token, nextState, now)
    }
    const receipt = allCommitted && conversationID !== null
      ? buildOperationReceipt(operationID, conversationID, after, retirement) : null
    return { label: FENCING_REFERENCE_LABEL, operationID, changes, receipt, effects: after }
  })
}

// W1 resolution: an intent with no dispatch marker proves no adapter call under the
// reference protocol. Only intent effects are resolved; dispatched/unknown effects
// refuse here and must go through readback reconciliation. Hold release uses the same
// Settings release logic once every effect is durably proved not accepted.
export async function resolveNotDispatchedOperation(authority, fence, input) {
  const token = normalizeFence(fence)
  if (!isRecord(input)) throw new TypeError("Resolution input is required")
  const operationID = boundedString(input.operationID, "operationID")
  const conversationID = boundedString(input.conversationID, "conversationID")
  const now = finiteNumber(input.now ?? Date.now(), "now")
  await authority.assertFence(token)
  return authority.commit(token, async tx => {
    const changes = []
    const before = await listEffectsForOperation(tx, authority.scope, operationID)
    if (before.length === 0) {
      throw new FencingPreconditionError("Operation has no effects to resolve as not dispatched.")
    }
    for (const effect of before) {
      if (effect.state === "intent") continue
      if (effect.state === "failed" && effect.failure?.provedNotAccepted === true) continue
      throw new FencingPreconditionError("Only intent effects without a dispatch marker can be proved not dispatched.")
    }
    for (const effect of before) {
      if (effect.state !== "intent") continue
      const resolved = await putEffectFailed(tx, authority.scope, token, {
        kind: effect.kind, operationID: effect.operationID,
      }, {
        provedNotAccepted: true, proof: "durable-dispatch-marker-absent",
        reason: "dispatch marker was never committed", kind: effect.kind,
      }, now)
      if (resolved.changed) changes.push({ kind: effect.kind, operationID: effect.operationID, state: resolved.effect.state })
    }
    const after = await listEffectsForOperation(tx, authority.scope, operationID)
    const settled = after.length > 0 && after.every(effect => effect.state === "failed" && effect.failure?.provedNotAccepted === true)
      ? await settleOperationHold(tx, authority.scope, token, { operationID, conversationID }, now)
      : { retirement: null }
    const currentState = await readConversationState(tx, authority.scope)
    if (currentState && currentState.state?.operationID === operationID) {
      await putConversationState(tx, authority.scope, token, operationStateFromEffects(operationID, after), now)
    }
    const receipt = after.length > 0 ? buildOperationReceipt(operationID, conversationID, after, settled.retirement) : null
    return {
      label: FENCING_REFERENCE_LABEL, operationID, resolved: true, changes,
      retirement: settled.retirement, receipt, effects: after,
    }
  })
}
