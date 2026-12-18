// Synthetic external-effect adapters and turn controller for PORT-3-FENCING-REFERENCE.
// Fixture-only: no production Stow, Settings, OpenCode or provider wiring and no durability claim.
import { closeSync, constants, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { dirname, join } from "node:path"
import {
  REVISION_PREFIX, applyWorkspaceEdits, readWorkspaceRevision, reconcileWorkspaceEdit,
} from "../../../runtime/stow/workspace.mjs"
import {
  EffectConflictError, FencingPreconditionError, NoBlindResendError, StaleFenceError, beginOperation,
  buildOperationReceipt, digestValue, listEffectsForOperation, operationStateFromEffects, putConversationState,
  putEffectCompleted, settingsView, settleOperationHold, boundedString,
} from "./fencing-reference.mjs"

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function codeOf(error) {
  return isRecord(error) && typeof error.code === "string" ? error.code : undefined
}

function readJsonFile(path, initial) {
  try {
    return JSON.parse(readFileSync(path, "utf8"))
  } catch (error) {
    if (codeOf(error) === "ENOENT") return initial
    throw error
  }
}

function writeJsonFile(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temp = path + "." + process.pid + "." + randomUUID() + ".tmp"
  writeFileSync(temp, JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600 })
  try {
    const descriptor = openSync(temp, "r")
    try { fsyncSync(descriptor) } finally { closeSync(descriptor) }
    renameSync(temp, path)
    const directory = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY)
    try { fsyncSync(directory) } finally { closeSync(directory) }
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  }
}

// Point-in-time fence pre-checks cannot prove absence after a stale pause:
// these synthetic adapters advertise provesNotStarted: false and absence stays unknown.
export function createPromptAdapter(authority, { directory, file = "prompts.json" } = {}) {
  const path = join(boundedString(directory, "prompt adapter directory"), file)
  const readState = () => readJsonFile(path, { prompts: {} })
  let dispatches = 0
  let readbacks = 0
  return {
    kind: "prompt",
    capabilities: Object.freeze({ idempotentReadback: true, provesNotStarted: false }),
    counters: () => ({ dispatches, readbacks }),
    async dispatch(fence, effect, payload) {
      await authority.assertFence(fence)
      const messageID = "msg_" + effect.operationID
      const sessionID = boundedString(payload?.sessionID, "prompt sessionID")
      if (payload?.messageID !== undefined && payload.messageID !== messageID) {
        throw new FencingPreconditionError("Prompt message ID must be msg_<reservationID>.")
      }
      const textDigest = digestValue(payload?.text ?? "")
      const state = readState()
      const existing = state.prompts[messageID]
      if (existing) {
        if (existing.sessionID !== sessionID || existing.textDigest !== textDigest ||
            existing.requestDigest !== effect.requestDigest) {
          throw new EffectConflictError("Synthetic prompt ID already holds different content or intent.")
        }
        dispatches++
        return {
          result: { id: messageID, sessionID, textDigest },
          evidence: { source: "synthetic-prompt-store", acceptedAt: existing.acceptedAt },
        }
      }
      const acceptedAt = Date.now()
      state.prompts[messageID] = { sessionID, textDigest, acceptedAt, requestDigest: effect.requestDigest }
      writeJsonFile(path, state)
      dispatches++
      return {
        result: { id: messageID, sessionID, textDigest },
        evidence: { source: "synthetic-prompt-store", acceptedAt },
      }
    },
    async readback(effect) {
      readbacks++
      const messageID = "msg_" + effect.operationID
      const row = readState().prompts[messageID]
      if (!row) return { status: "not-found" }
      const request = isRecord(effect.request) ? effect.request : null
      if (!request || request.messageID !== messageID || typeof request.sessionID !== "string" ||
          typeof request.text !== "string" || row.sessionID !== request.sessionID ||
          row.textDigest !== digestValue(request.text) || row.requestDigest !== effect.requestDigest) {
        return { status: "unknown", reason: "prompt readback mismatch" }
      }
      return {
        status: "committed",
        result: { id: messageID, sessionID: row.sessionID, textDigest: row.textDigest },
        evidence: { source: "synthetic-prompt-store", acceptedAt: row.acceptedAt },
        requestDigest: row.requestDigest,
      }
    },
    state: readState,
  }
}

export function createProviderAdapter(authority, {
  directory, idempotentReadback = false, failAfterAccept = false, file = "provider.json",
} = {}) {
  const path = join(boundedString(directory, "provider adapter directory"), file)
  const initial = () => ({ accepts: [], byKey: {} })
  const readState = () => readJsonFile(path, initial())
  let dispatches = 0
  let readbacks = 0
  return {
    kind: "provider-charge",
    capabilities: Object.freeze({ idempotentReadback, provesNotStarted: false }),
    counters: () => ({ dispatches, readbacks }),
    async dispatch(fence, effect, payload) {
      await authority.assertFence(fence)
      const amount = payload?.amount ?? 0
      if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0) {
        throw new TypeError("Provider amount must be finite nonnegative")
      }
      const expectedRequestDigest = digestValue({ amount })
      if (expectedRequestDigest !== effect.requestDigest) {
        throw new EffectConflictError("Synthetic provider request differs from the effect digest.")
      }
      const state = readState()
      const key = effect.idempotencyKey
      if (idempotentReadback && state.byKey[key]) {
        const existing = state.byKey[key]
        if (existing.receipt.operationID !== effect.operationID || existing.receipt.amount !== amount ||
            existing.requestDigest !== effect.requestDigest || expectedRequestDigest !== effect.requestDigest) {
          throw new EffectConflictError("Synthetic provider idempotency key holds different intent.")
        }
        dispatches++
        return {
          result: existing.receipt,
          evidence: { source: "synthetic-provider", chargeID: existing.receipt.chargeID },
        }
      }
      const receipt = {
        accepted: true, operationID: effect.operationID, amount,
        chargeID: "charge-" + digestValue([key, amount]).slice(0, 16),
      }
      const acceptedAt = Date.now()
      state.accepts.push({ key, receipt, acceptedAt, requestDigest: effect.requestDigest })
      if (!state.byKey[key]) state.byKey[key] = { receipt, acceptedAt, requestDigest: effect.requestDigest }
      writeJsonFile(path, state)
      dispatches++
      if (failAfterAccept) throw new Error("synthetic provider connection lost after accept")
      return {
        result: receipt,
        evidence: { source: "synthetic-provider", chargeID: receipt.chargeID },
      }
    },
    async readback(effect) {
      readbacks++
      if (!idempotentReadback) return { status: "unknown", reason: "provider exposes no idempotent readback" }
      const row = readState().byKey[effect.idempotencyKey]
      if (!row) return { status: "not-found" }
      const request = isRecord(effect.request) ? effect.request : null
      const expectedAmount = request?.amount ?? effect.lookup?.amount
      const observedRequestDigest = digestValue({ amount: row.receipt.amount })
      if (!request || typeof expectedAmount !== "number" || row.receipt.operationID !== effect.operationID ||
          row.receipt.amount !== expectedAmount || row.requestDigest !== effect.requestDigest ||
          observedRequestDigest !== effect.requestDigest) {
        return { status: "unknown", reason: "provider readback mismatch" }
      }
      return {
        status: "committed",
        result: row.receipt,
        evidence: { source: "synthetic-provider", chargeID: row.receipt.chargeID },
        requestDigest: observedRequestDigest,
      }
    },
    state: readState,
  }
}

export function createFencedWorkspaceApi(api, authority, fence) {
  return {
    async get(key) {
      return api.get(key)
    },
    async put(key, data, options) {
      await authority.assertFence(fence)
      return api.put(key, data, options)
    },
    precondition: error => typeof api.precondition === "function"
      ? api.precondition(error) : error?.status === 412,
    writeCount: () => typeof api.writeCount === "function" ? api.writeCount() : 0,
    readCount: key => typeof api.readCount === "function" ? api.readCount(key) : 0,
  }
}

function editDataBytes(data) {
  if (typeof data === "string") return Buffer.from(new TextEncoder().encode(data))
  if (data instanceof Uint8Array) return Buffer.from(data)
  if (Array.isArray(data) && data.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255)) {
    return Buffer.from(data)
  }
  if (isRecord(data) && data.encoding === "base64" && typeof data.data === "string") {
    return Buffer.from(data.data, "base64")
  }
  if (isRecord(data)) {
    const keys = Object.keys(data)
    if (keys.length > 0 && keys.every((key, index) => key === String(index)) &&
        keys.every(key => Number.isInteger(data[key]) && data[key] >= 0 && data[key] <= 255)) {
      return Buffer.from(keys.map(key => data[key]))
    }
  }
  return null
}

function requestEditData(data) {
  if (typeof data === "string") return data
  if (data instanceof Uint8Array) return { encoding: "base64", data: Buffer.from(data).toString("base64") }
  if (Array.isArray(data) && data.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255)) {
    return { encoding: "base64", data: Buffer.from(data).toString("base64") }
  }
  throw new TypeError("Workspace edit data must be a string, Uint8Array or byte array")
}

function requestWorkspaceEdits(edits) {
  if (!Array.isArray(edits)) throw new TypeError("Workspace edits are required")
  return edits.map(edit => {
    if (!isRecord(edit) || typeof edit.path !== "string") throw new TypeError("Workspace edit path is required")
    if (edit.delete === true) return { path: edit.path, delete: true }
    if (edit.executable !== undefined && typeof edit.executable !== "boolean") {
      throw new TypeError("Workspace edit executable must be boolean")
    }
    return {
      path: edit.path, data: requestEditData(edit.data),
      ...(edit.executable === undefined ? {} : { executable: edit.executable }),
    }
  })
}

async function manifestMatchesRequest(api, effect, lookup) {
  const request = isRecord(effect.request) ? effect.request : null
  if (!request || request.expectedRevision !== lookup.parentRevision ||
      request.revisionID !== lookup.revisionID || !Array.isArray(request.edits)) return false
  let parent = null
  try {
    parent = lookup.parentRevision === null ? null : await readWorkspaceRevision(api, lookup.parentRevision)
    const candidate = await readWorkspaceRevision(api, lookup.revisionID)
    if (candidate.parentRevision !== lookup.parentRevision) return false
    const expected = new Map((parent?.files ?? []).map(file => [
      file.path, { data: Buffer.from(file.data), executable: file.executable === true },
    ]))
    for (const edit of request.edits) {
      if (!isRecord(edit) || typeof edit.path !== "string") return false
      if (edit.delete === true) expected.delete(edit.path)
      else {
        const data = editDataBytes(edit.data)
        if (!data) return false
        const prior = expected.get(edit.path)
        const executable = edit.executable === undefined
          ? (prior?.executable ?? false) : edit.executable === true
        expected.set(edit.path, { data, executable })
      }
    }
    if (candidate.files.length !== expected.size) return false
    for (const file of candidate.files) {
      const wanted = expected.get(file.path)
      if (!wanted || wanted.executable !== (file.executable === true) ||
          !Buffer.from(file.data).equals(wanted.data)) return false
    }
    return true
  } catch {
    return false
  }
}

export function createStowAdapter(authority, api) {
  let dispatches = 0
  let readbacks = 0
  async function readStatus(revisionID) {
    try {
      await api.get(REVISION_PREFIX + revisionID)
      return "present"
    } catch (error) {
      if (error?.status === 404 || error?.code === "not_found" || error?.code === "object_not_found") return "missing"
      throw error
    }
  }
  return {
    kind: "workspace-edit",
    capabilities: Object.freeze({ idempotentReadback: true, provesNotStarted: false }),
    counters: () => ({ dispatches, readbacks }),
    async dispatch(fence, effect, payload) {
      await authority.assertFence(fence)
      const expectedRevision = boundedString(payload?.expectedRevision, "expectedRevision", 64)
      const revisionID = boundedString(payload?.revisionID, "revisionID", 64)
      if (!Array.isArray(payload?.edits)) throw new TypeError("Workspace edits are required")
      const fencedApi = createFencedWorkspaceApi(api, authority, fence)
      const result = await applyWorkspaceEdits(fencedApi, expectedRevision, payload.edits, revisionID)
      dispatches++
      return { result, evidence: { source: "synthetic-stow", status: result.status } }
    },
    async readback(effect) {
      readbacks++
      const lookup = effect.lookup
      if (!isRecord(lookup) || typeof lookup.revisionID !== "string" || typeof lookup.parentRevision !== "string") {
        return { status: "unknown", reason: "workspace lookup is missing" }
      }
      try {
        if (await readStatus(lookup.revisionID) === "missing") return { status: "not-found" }
      } catch {
        return { status: "unknown", reason: "workspace object store is unreadable" }
      }
      if (!await manifestMatchesRequest(api, effect, lookup)) {
        return { status: "unknown", reason: "workspace readback mismatch" }
      }
      const reconciled = await reconcileWorkspaceEdit(api, {
        revisionID: lookup.revisionID, parentRevision: lookup.parentRevision,
      })
      if (reconciled.status !== "committed") {
        return { status: "unknown", reason: "reconcileWorkspaceEdit=" + reconciled.status }
      }
      return {
        status: "committed", result: reconciled, evidence: { source: "synthetic-stow" },
        requestDigest: effect.requestDigest,
      }
    },
    state: () => api,
  }
}

export function createUsageAdapter(authority) {
  let dispatches = 0
  let readbacks = 0
  return {
    kind: "usage",
    capabilities: Object.freeze({ idempotentReadback: true, provesNotStarted: false }),
    counters: () => ({ dispatches, readbacks }),
    async dispatch(fence, effect, payload) {
      const body = {
        conversationID: payload?.conversationID ?? effect.lookup?.conversationID,
        sessionID: payload?.sessionID ?? effect.lookup?.sessionID,
        sourceID: payload?.sourceID ?? effect.lookup?.sourceID,
        date: payload?.date ?? effect.lookup?.date,
        costUSD: payload?.costUSD ?? effect.lookup?.costUSD,
        input: payload?.input ?? effect.lookup?.input,
        output: payload?.output ?? effect.lookup?.output,
      }
      if (payload?.assistantMessageID !== undefined) body.assistantMessageID = payload.assistantMessageID
      const response = await authority.settingsRequest(fence, new Request("https://settings/usage", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      }))
      const json = await response.json()
      if (!response.ok) throw new EffectConflictError("Settings usage adapter refused with status " + response.status)
      dispatches++
      return {
        result: { ok: true, costUSD: json.costUSD, input: json.input, output: json.output },
        evidence: { source: "settings-usage", status: response.status },
      }
    },
    async readback(effect) {
      readbacks++
      const lookup = effect.lookup
      if (!isRecord(lookup) || typeof lookup.conversationID !== "string" || typeof lookup.sessionID !== "string" ||
          typeof lookup.sourceID !== "string" || typeof lookup.date !== "string") {
        return { status: "unknown", reason: "usage lookup is missing" }
      }
      const sourceKey = "usage-source:" + JSON.stringify([lookup.conversationID, lookup.sessionID, lookup.sourceID])
      const aggregateKey = "usage:" + lookup.date + ":" + lookup.conversationID
      return authority.read(async tx => {
        const view = settingsView(tx, authority.scope)
        const source = await view.get(sourceKey)
        if (!source) return { status: "not-found" }
        if (!isRecord(source) || source.date !== lookup.date || source.costUSD !== lookup.costUSD ||
            source.input !== lookup.input || source.output !== lookup.output || source.sourceKind !== "native" ||
            (source.assistantMessageID ?? undefined) !== (lookup.assistantMessageID ?? undefined)) {
          return { status: "unknown", reason: "usage readback mismatch" }
        }
        const observedRequest = {
          conversationID: lookup.conversationID, sessionID: lookup.sessionID, sourceID: lookup.sourceID,
          date: source.date, costUSD: source.costUSD, input: source.input, output: source.output,
          ...(source.assistantMessageID === undefined ? {} : { assistantMessageID: source.assistantMessageID }),
        }
        const requestDigest = digestValue(observedRequest)
        if (requestDigest !== effect.requestDigest) return { status: "unknown", reason: "usage readback mismatch" }
        const aggregate = await view.get(aggregateKey)
        if (!aggregate) return { status: "unknown", reason: "usage aggregate row is missing" }
        return {
          status: "committed",
          result: { ok: true, costUSD: aggregate.costUSD, input: aggregate.input, output: aggregate.output },
          evidence: { source: "settings-usage-source", sourceKey },
          requestDigest,
        }
      })
    },
  }
}

export function createFileWorkspaceApi(directory) {
  const root = boundedString(directory, "file workspace directory")
  const path = join(root, "workspace-objects.json")
  const readState = () => readJsonFile(path, { nextEtag: 1, writes: 0, objects: {} })
  function precondition() {
    const error = new Error("precondition failed")
    error.status = 412
    return error
  }
  return {
    async put(key, data, options = {}) {
      const state = readState()
      const previous = state.objects[key]
      if (options.ifNoneMatch === "*" && previous) throw precondition()
      if (options.ifMatch !== undefined && previous?.etag !== options.ifMatch) throw precondition()
      const stored = new Uint8Array(data)
      const etag = "etag-" + state.nextEtag++
      state.objects[key] = {
        etag, contentType: options.contentType ?? null,
        dataBase64: Buffer.from(stored).toString("base64"),
      }
      state.writes++
      writeJsonFile(path, state)
      return { etag }
    },
    async get(key) {
      const row = readState().objects[key]
      if (!row) {
        const error = new Error("not found: " + key)
        error.status = 404
        throw error
      }
      return {
        data: new Uint8Array(Buffer.from(row.dataBase64, "base64")),
        etag: row.etag, contentType: row.contentType,
      }
    },
    precondition: error => error?.status === 412,
    writeCount: () => readState().writes,
    readCount: () => 0,
    state: readState,
  }
}

export async function dispatchEffect(authority, fence, adapter, identity, payload, options = {}) {
  const marked = await authority.markDispatched(fence, identity, options)
  if (!marked.dispatched) {
    if (marked.effect.state === "committed") return { replayed: true, effect: marked.effect, outcome: null }
    throw new NoBlindResendError("Effect is already " + marked.effect.state + "; reconcile instead of resending.")
  }
  const record = await authority.getEffect(identity.kind, identity.operationID)
  if (!record) throw new FencingPreconditionError("Effect record disappeared before dispatch.")
  const outcome = await adapter.dispatch(fence, record, payload)
  return { replayed: false, effect: marked.effect, outcome }
}

export async function runTurn(authority, fence, adapters, input, hooks = {}) {
  const date = input.date
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new TypeError("Turn date is required")
  if (typeof input.conversationID !== "string" || typeof input.reservationID !== "string" ||
      typeof input.sessionID !== "string") throw new TypeError("Turn identity is required")
  const now = input.now ?? Date.parse(date + "T12:00:00.000Z")
  const operationID = input.reservationID
  if (typeof hooks.w0 === "function") await hooks.w0({ window: "W0", operationID })
  const effects = []
  const payloads = new Map()
  if (input.prompt !== undefined) {
    const messageID = "msg_" + operationID
    const request = { sessionID: input.sessionID, messageID, text: input.prompt.text }
    effects.push({ kind: "prompt", operationID, request, lookup: { sessionID: input.sessionID, messageID } })
    payloads.set("prompt", { sessionID: input.sessionID, messageID, text: input.prompt.text })
  }
  if (input.workspaceEdit !== undefined) {
    const { expectedRevision, revisionID, edits } = input.workspaceEdit
    const request = { expectedRevision, revisionID, edits: requestWorkspaceEdits(edits) }
    effects.push({
      kind: "workspace-edit", operationID, request, lookup: { parentRevision: expectedRevision, revisionID },
    })
    payloads.set("workspace-edit", { expectedRevision, revisionID, edits })
  }
  if (input.usage !== undefined) {
    const usage = input.usage
    const request = {
      conversationID: input.conversationID, sessionID: input.sessionID, sourceID: usage.sourceID, date,
      costUSD: usage.costUSD, input: usage.input, output: usage.output,
      ...(usage.assistantMessageID === undefined ? {} : { assistantMessageID: usage.assistantMessageID }),
    }
    effects.push({ kind: "usage", operationID, request, lookup: { ...request } })
    payloads.set("usage", { ...request })
  }
  if (input.provider !== undefined) {
    const amount = input.provider.amount
    effects.push({ kind: "provider-charge", operationID, request: { amount }, lookup: { amount } })
    payloads.set("provider-charge", { amount })
  }
  if (effects.length === 0) throw new TypeError("Turn has no effects")
  const begun = await beginOperation(authority, fence, {
    conversationID: input.conversationID, reservationID: operationID,
    costUSD: input.costUSD, budgetUSD: input.budgetUSD, effects,
    sessionID: input.sessionID, now,
  })
  if (typeof hooks.w1 === "function") {
    await hooks.w1({ window: "W1", operationID, granted: begun.granted, effects: begun.effects })
  }
  const dispatched = []
  for (const effect of begun.effects) {
    const marked = await authority.markDispatched(fence, { kind: effect.kind, operationID }, { now })
    if (!marked.dispatched) throw new NoBlindResendError("Turn effect was already dispatched; reconcile instead.")
    dispatched.push(marked.effect)
  }
  if (typeof hooks.w2 === "function") await hooks.w2({ window: "W2", operationID, effects: dispatched })
  const outcomes = new Map()
  for (const effect of dispatched) {
    const adapter = isRecord(adapters) ? adapters[effect.kind] : undefined
    if (!adapter || typeof adapter.dispatch !== "function") {
      throw new FencingPreconditionError("Missing external adapter for " + effect.kind)
    }
    const record = await authority.getEffect(effect.kind, operationID)
    if (!record) throw new FencingPreconditionError("Effect record disappeared before dispatch.")
    outcomes.set(effect.kind, await adapter.dispatch(fence, record, payloads.get(effect.kind)))
  }
  if (typeof hooks.w3 === "function") await hooks.w3({ window: "W3", operationID })
  const receipt = await authority.commit(fence, async tx => {
    for (const [kind, outcome] of outcomes) {
      await putEffectCompleted(tx, authority.scope, fence, { kind, operationID }, {
        result: outcome.result, evidence: outcome.evidence,
      }, now)
    }
    const settled = await settleOperationHold(tx, authority.scope, fence, {
      operationID, conversationID: input.conversationID,
    }, now)
    const effectsAfter = await listEffectsForOperation(tx, authority.scope, operationID)
    await putConversationState(tx, authority.scope, fence,
      operationStateFromEffects(operationID, effectsAfter), now)
    return buildOperationReceipt(operationID, input.conversationID, effectsAfter, settled.retirement)
  })
  if (typeof hooks.w4 === "function") await hooks.w4({ window: "W4", operationID, receipt })
  return receipt
}
export { StaleFenceError }
