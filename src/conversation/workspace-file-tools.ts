import type { ConversationState } from "../conversation-state"
import { readBoundedJsonResponse } from "../http-json"
import { validateWorkspaceRevisionPath } from "../workspace-revision-snapshot"
import { checkedEditText, WORKSPACE_TOOL_LIMITS } from "../workspace-file-limits"
import { openCodeToolIdentity, toolSignal, type ScopedTool, type ScopedToolPlugin } from "./native-check-tools"
export const workspaceToolNames = Object.freeze({
  head: "workspace_head",
  read: "workspace_read_file",
  edit: "workspace_edit_files",
  editResult: "workspace_edit_result",
  discard: "workspace_discard_edit",
})

export { WORKSPACE_TOOL_LIMITS } from "../workspace-file-limits"

type WorkspaceStub = { fetch(request: Request): Promise<Response> }
type LedgerTransaction = {
  get<T = unknown>(key: string): Promise<T | undefined>
  put(key: string, value: unknown): Promise<void>
}
type WorkspaceToolLedger = {
  transaction<T>(callback: (transaction: LedgerTransaction) => Promise<T>): Promise<T>
}

export interface WorkspaceToolsPluginOptions {
  /** Server-selected Stow workspace; never accepted from a tool argument. */
  workspace: WorkspaceStub
  readPaths: readonly string[]
  writePaths: readonly string[]
  /** Durable storage owned by the task's server-selected host. */
  ledger: WorkspaceToolLedger
  /** Resolves to the persisted dispatched reservation/operation identifier. */
  operationID: (call: ToolIdentity) => Promise<string>
  /** Embedded hosts check prompt ownership and read live dispatch state from the discard transaction when supplied. */
  editTurnID?: (call: ToolIdentity, operationID: string, tx?: Pick<LedgerTransaction, "get">) => Promise<string>
}

type ToolIdentity = { sessionID: string; messageID: string; callID: string }
/** Resolve each tool call against the current dispatched Conversation session. */
export function dispatchedWorkspaceOperation(state: Pick<ConversationState, "turnID" | "sessionID" | "budgetReservation">, call: ToolIdentity): string {
  const reservation = state.budgetReservation
  if (!state.turnID || !reservation?.dispatched || state.sessionID !== call.sessionID) {
    throw new Error("Workspace tools require the owning session and a dispatched operation")
  }
  return reservation.reservationID
}

type EditInput = { expectedRevision: string; edits: Array<{ path: string; text: string; executable?: boolean }> }
type Intent = {
  schemaVersion: 1
  operationID: string
  sessionID: string
  messageID: string
  callID: string
  inputDigest: string
  candidateID: string
  expectedRevision: string
  turnID?: string
  discarded?: true
  result?: EditResult
}
type EditResult =
  | { status: "committed"; revisionID: string; parentRevision: string }
  | { status: "conflict"; candidateRevision: string; parentRevision: string; headRevision: string }
  | { status: "discarded"; candidateRevision: string; parentRevision: string; headRevision: string }
  | { status: "queued"; candidateRevision: string; parentRevision: string; headRevision: string }
  | { status: "unknown"; candidateRevision: string; parentRevision: string; headRevision: string }

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
function grantedPaths(paths: readonly string[]): readonly string[] {
  if (!Array.isArray(paths) || paths.length > 64) throw new TypeError("Invalid workspace file grant")
  return Object.freeze([...new Set(paths.map(validateWorkspaceRevisionPath))])
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function boundedID(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length < 1 || value.length > 256 || !/^[A-Za-z0-9_.:-]+$/.test(value)) {
    throw new TypeError(`workspace tool: invalid ${label}`)
  }
  return value
}

function checkedRevision(value: unknown, label: string): string {
  if (typeof value !== "string" || !uuid.test(value)) throw new TypeError(`workspace tool: invalid ${label}`)
  return value
}

function checkedPath(value: unknown, allowedPaths: readonly string[]): string {
  if (typeof value !== "string" || !allowedPaths.includes(value)) throw new TypeError("workspace tool: path is outside the workspace grant")
  return value
}

function checkedReadInput(input: unknown, paths: readonly string[]): { revisionID: string; path: string } {
  if (!record(input) || Object.keys(input).sort().join(",") !== "path,revisionID") {
    throw new TypeError("workspace tool: read requires only revisionID and path")
  }
  return { revisionID: checkedRevision(input.revisionID, "revisionID"), path: checkedPath(input.path, paths) }
}

function checkedEditInput(input: unknown, paths: readonly string[]): EditInput {
  if (!record(input) || Object.keys(input).sort().join(",") !== "edits,expectedRevision") {
    throw new TypeError("workspace tool: edit requires only expectedRevision and edits")
  }
  const expectedRevision = checkedRevision(input.expectedRevision, "expectedRevision")
  if (!Array.isArray(input.edits) || input.edits.length < 1 || input.edits.length > WORKSPACE_TOOL_LIMITS.maxEdits) {
    throw new TypeError("workspace tool: edit count is outside the tool limit")
  }
  let total = 0
  const seen = new Set<string>()
  const edits = []
  for (const item of input.edits) {
    const checked = checkedEditItem(item, seen, paths)
    total += checked.size
    if (total > WORKSPACE_TOOL_LIMITS.maxEditBytes) throw new TypeError("workspace tool: combined edit exceeds the input limit")
    edits.push(checked.edit)
  }
  return { expectedRevision, edits }
}

function checkedEditItem(value: unknown, seen: Set<string>, paths: readonly string[]): { edit: EditInput["edits"][number]; size: number } {
  if (!record(value) || Object.keys(value).some(key => !["path", "text", "executable"].includes(key))) {
    throw new TypeError("workspace tool: each edit must contain path, text, and optional executable")
  }
  const path = checkedPath(value.path, paths)
  if (seen.has(path)) throw new TypeError("workspace tool: duplicate edit path")
  seen.add(path)
  const { text, size } = checkedEditText(value.text)
  if (value.executable !== undefined && typeof value.executable !== "boolean") {
    throw new TypeError("workspace tool: executable must be boolean")
  }
  return { edit: { path, text, ...(value.executable === undefined ? {} : { executable: value.executable }) }, size }
}

function sha256(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return crypto.subtle.digest("SHA-256", copy.buffer).then(value =>
    Array.from(new Uint8Array(value), byte => byte.toString(16).padStart(2, "0")).join(""))
}

function canonicalEditInput(input: EditInput): string {
  return JSON.stringify({ expectedRevision: input.expectedRevision, edits: input.edits })
}

async function toolLedgerKey(identity: ToolIdentity, operationID: string): Promise<string> {
  const material = JSON.stringify([operationID, identity.sessionID, identity.messageID, identity.callID])
  return `workspace-tool:v1:${await sha256(encoder.encode(material))}`
}

function editHandleKey(operationID: string, sessionID: string, candidateID: string) {
  return "workspace-edit-handle:v1:" + JSON.stringify([operationID, sessionID, candidateID])
}

async function postWorkspace(workspace: WorkspaceStub, operation: string, payload: unknown, context?: unknown): Promise<unknown> {
  const active = toolSignal(context)
  const timeout = AbortSignal.timeout(15_000)
  const response = await workspace.fetch(new Request(`https://workspace/${operation}`, {
    method: "POST",
    signal: active ? AbortSignal.any([active, timeout]) : timeout,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  }))
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new Error(`workspace ${operation} failed (${response.status})`)
  }
  const parsed = await readBoundedJsonResponse(response, WORKSPACE_TOOL_LIMITS.maxResponseBytes, 15_000)
  if (!record(parsed)) throw new Error("workspace returned malformed response")
  return Object.hasOwn(parsed, "observed") ? parsed.observed : parsed
}

function sameIntent(value: unknown, intent: Intent): value is Intent {
  return record(value) && value.schemaVersion === 1 && value.operationID === intent.operationID &&
    value.sessionID === intent.sessionID && value.messageID === intent.messageID && value.callID === intent.callID &&
    value.inputDigest === intent.inputDigest && typeof value.candidateID === "string" && uuid.test(value.candidateID) &&
    value.expectedRevision === intent.expectedRevision
}

async function claimIntent(ledger: WorkspaceToolLedger, key: string, proposed: Intent): Promise<{ intent: Intent; created: boolean }> {
  return ledger.transaction(async transaction => {
    const current = await transaction.get<unknown>(key)
    if (current !== undefined) {
      if (!sameIntent(current, proposed)) throw new Error("workspace tool call identity was reused with different input")
      // Index pending receipts written by hosts predating the result tool.
      const handle = editHandleKey(proposed.operationID, proposed.sessionID, current.candidateID)
      if (await transaction.get(handle) === undefined) await transaction.put(handle, key)
      return { intent: current, created: false }
    }
    await transaction.put(key, proposed)
    await transaction.put(editHandleKey(proposed.operationID, proposed.sessionID, proposed.candidateID), key)
    return { intent: proposed, created: true }
  })
}

async function saveResult(ledger: WorkspaceToolLedger, key: string, intent: Intent, result: EditResult): Promise<EditResult> {
  return ledger.transaction(async transaction => {
    const current = await transaction.get<unknown>(key)
    if (!sameIntent(current, intent) || current.candidateID !== intent.candidateID) throw new Error("workspace tool intent changed during publication")
    // A delayed inspection must not overwrite a terminal decision.
    const saved = savedResult(current)
    if (saved) return saved
    if (terminal(result)) await transaction.put(key, { ...current, result })
    return result
  })
}

function hasExactKeys(value: Record<string, unknown>, expected: string): boolean {
  return Object.keys(value).sort().join(",") === expected
}

function validInspectionHead(value: unknown): value is string {
  return value === "unknown" || typeof value === "string" && uuid.test(value)
}

function validCommittedReceipt(value: Record<string, unknown>, intent: Intent, inspection: boolean): boolean {
  if (value.status !== "committed" || value.revisionID !== intent.candidateID || value.parentRevision !== intent.expectedRevision) return false
  if (hasExactKeys(value, "parentRevision,revisionID,status")) return true
  if (!inspection || value.writes !== 0) return false
  return hasExactKeys(value, "parentRevision,revisionID,status,writes") ||
    hasExactKeys(value, "headRevision,parentRevision,revisionID,status,writes") && validInspectionHead(value.headRevision)
}

function validUnpublishedReceipt(value: Record<string, unknown>, intent: Intent, inspection: boolean): boolean {
  if ((value.status !== "conflict" && value.status !== "queued") || value.candidateRevision !== intent.candidateID ||
    value.parentRevision !== intent.expectedRevision || !validInspectionHead(value.headRevision)) return false
  return validUnpublishedShape(value, inspection)
}

function validUnpublishedShape(value: Record<string, unknown>, inspection: boolean) {
  if (value.status === "conflict" && (value.headRevision === "unknown" || value.headRevision === value.parentRevision)) return false
  if (value.status === "queued" && Object.hasOwn(value, "queuePosition")) return validQueuePosition(value, inspection)
  if (!inspection) return hasExactKeys(value, "candidateRevision,headRevision,parentRevision,status")
  return typeof value.headRevision === "string" && uuid.test(value.headRevision) && value.writes === 0 &&
    hasExactKeys(value, "candidateRevision,headRevision,parentRevision,status,writes")
}

function validQueuePosition(value: Record<string, unknown>, inspection: boolean) {
  const { active, queuePosition, ...rest } = value
  const keys = "candidateRevision,headRevision,parentRevision,status"
  if (active === true ? queuePosition !== 0 : !Number.isSafeInteger(queuePosition) || Number(queuePosition) < 1) return false
  if (Object.hasOwn(value, "active") && active !== true) return false
  return inspection ? rest.writes === 0 && hasExactKeys(rest, keys + ",writes") : hasExactKeys(rest, keys)
}

function validateResult(value: unknown, intent: Intent, inspection = false): EditResult | undefined {
  if (!record(value)) return undefined
  if (validCommittedReceipt(value, intent, inspection)) {
    return { status: "committed", revisionID: intent.candidateID, parentRevision: intent.expectedRevision }
  }
  if ((value.status === "conflict" || value.status === "queued") && validUnpublishedReceipt(value, intent, inspection)) {
    return { status: value.status, candidateRevision: intent.candidateID, parentRevision: intent.expectedRevision, headRevision: value.headRevision as string }
  }
  return undefined
}

function terminal(result: EditResult | undefined) {
  return result?.status === "committed" || result?.status === "conflict"
}

function savedResult(intent: Intent): EditResult | undefined {
  const stored = validateResult(intent.result, intent)
  if (stored?.status === "conflict" && intent.discarded) return { ...stored, status: "discarded" }
  return terminal(stored) ? stored : undefined
}

async function resultIntent(options: WorkspaceToolsPluginOptions, key: string, intent: Intent, context: unknown): Promise<EditResult> {
  toolSignal(context)
  return savedResult(intent) ?? saveResult(options.ledger, key, intent, await inspectIntent(options.workspace, intent, context))
}

function unknownResult(intent: Intent, headRevision = "unknown"): EditResult {
  return { status: "unknown", candidateRevision: intent.candidateID, parentRevision: intent.expectedRevision, headRevision }
}

async function inspectIntent(workspace: WorkspaceStub, intent: Intent, context: unknown): Promise<EditResult> {
  try {
    const value = await postWorkspace(workspace, "workspace-inspect", {
      revisionID: intent.candidateID,
      parentRevision: intent.expectedRevision,
    }, context)
    const result = validateResult(value, intent, true)
    const observedHead = record(value) && (value.headRevision === "unknown" || typeof value.headRevision === "string" && uuid.test(value.headRevision))
      ? value.headRevision
      : "unknown"
    return result ?? unknownResult(intent, observedHead)
  } catch {
    return unknownResult(intent)
  }
}

async function resolveEdit(
  options: WorkspaceToolsPluginOptions,
  input: EditInput,
  context: unknown,
): Promise<EditResult> {
  const identity = openCodeToolIdentity(context)
  const [activeID, inputDigest] = await Promise.all([options.operationID(identity), sha256(encoder.encode(canonicalEditInput(input)))])
  const operationID = boundedID(activeID, "operation id")
  const [key, turnID] = await Promise.all([toolLedgerKey(identity, operationID), options.editTurnID?.(identity, operationID)])
  const proposed: Intent = {
    schemaVersion: 1,
    operationID,
    ...identity,
    inputDigest,
    candidateID: crypto.randomUUID(),
    ...(turnID ? { turnID } : {}),
    expectedRevision: input.expectedRevision,
  }
  toolSignal(context)
  const claimed = await claimIntent(options.ledger, key, proposed)
  if (!claimed.created) return resultIntent(options, key, claimed.intent, context)
  // A refused post-claim edit leaves its original intent for inspection only.
  if (options.editTurnID && await options.editTurnID(identity, operationID) !== turnID) {
    throw new Error("Workspace edit turn changed")
  }

  try {
    const value = await postWorkspace(options.workspace, "workspace-edit", {
      expected: input.expectedRevision,
      candidate: claimed.intent.candidateID,
      edits: input.edits.map(edit => ({ path: edit.path, data: edit.text, ...(edit.executable === undefined ? {} : { executable: edit.executable }) })),
    }, context)
    const result = validateResult(value, claimed.intent) ?? unknownResult(claimed.intent)
    return await saveResult(options.ledger, key, claimed.intent, result)
  } catch {
    toolSignal(context)
    return resultIntent(options, key, claimed.intent, context)
  }
}

function toolText(value: unknown): string {
  return JSON.stringify(value)
}

async function discardConflict(options: WorkspaceToolsPluginOptions, tx: LedgerTransaction, intent: Intent,
  { call, turnID, key, context }: { call: ToolIdentity; turnID?: string; key: string; context: unknown }) {
  if (validateResult(intent.result, intent)?.status !== "conflict") throw new Error("Inspect a confirmed conflict before discarding")
  if (options.editTurnID) {
    const active = await options.editTurnID(call, intent.operationID, tx)
    if (!active || active !== turnID || active !== intent.turnID) throw new Error("Workspace edit turn changed")
  } else if (intent.turnID || await options.operationID(call) !== intent.operationID) {
    throw new Error("Workspace edit operation changed")
  }
  const discarded: Intent = { ...intent, discarded: true }
  toolSignal(context)
  await tx.put(key, discarded)
  return discarded
}

async function editReceipt(options: WorkspaceToolsPluginOptions, raw: unknown, context: unknown, discard = false) {
  if (!record(raw) || !hasExactKeys(raw, "candidateRevision")) throw new TypeError("workspace edit result requires a candidate revision")
  const candidate = checkedRevision(raw.candidateRevision, "candidate revision")
  const call = openCodeToolIdentity(context)
  const { sessionID } = call
  const operationID = boundedID(await options.operationID(call), "operation id")
  const turnID = discard ? await options.editTurnID?.(call, operationID) : undefined
  const receipt = await options.ledger.transaction(async tx => {
    const key = await tx.get<string>(editHandleKey(operationID, sessionID, candidate))
    if (!key) throw new Error("No edit receipt for this operation")
    const intent = await tx.get<Intent>(key)
    if (!intent || intent.operationID !== operationID || intent.sessionID !== sessionID || intent.candidateID !== candidate) {
      throw new Error("No edit receipt for this operation")
    }
    if (discard && !intent.discarded) {
      return { key, intent: await discardConflict(options, tx, intent, { call, turnID, key, context }) }
    }
    return { key, intent }
  })
  return resultIntent(options, receipt.key, receipt.intent, context)
}

function readFileTool(options: WorkspaceToolsPluginOptions, readPaths: readonly string[]): ScopedTool {
  return {
    name: workspaceToolNames.read,
    description: "Read one granted text file at a named immutable workspace revision.",
    options: { codemode: true },
    input: {
      type: "object",
      properties: { revisionID: { type: "string" }, path: { type: "string", enum: readPaths } },
      required: ["revisionID", "path"], additionalProperties: false,
    },
    async execute(raw, context) {
      const input = checkedReadInput(raw, readPaths)
      boundedID(await options.operationID(openCodeToolIdentity(context)), "operation id")
      const result = await postWorkspace(options.workspace, "workspace-file", input, context)
      if (!record(result) || result.revisionID !== input.revisionID) throw new Error("workspace returned the wrong named revision")
      if (result.file === null) return { content: toolText({ revisionID: input.revisionID, path: input.path, missing: true }) }
      if (!record(result.file) || result.file.path !== input.path || !Array.isArray(result.file.data) ||
        result.file.data.length > WORKSPACE_TOOL_LIMITS.maxReadBytes ||
        !result.file.data.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255) ||
        typeof result.file.executable !== "boolean") {
        throw new Error("workspace file response is malformed or exceeds the read limit")
      }
      const text = decoder.decode(Uint8Array.from(result.file.data as number[]))
      return { content: toolText({ revisionID: input.revisionID, path: input.path, text, executable: result.file.executable }) }
    },
  }
}

/** Bind CodeMode file tools to one server-selected workspace and durable intent ledger. */
export function createWorkspaceToolsPlugin(options: WorkspaceToolsPluginOptions) {
  if (!options || typeof options.workspace?.fetch !== "function" ||
    typeof options.ledger?.transaction !== "function" || typeof options.operationID !== "function") {
    throw new TypeError("workspace tool plugin requires a selected workspace, durable ledger, and operation id callback")
  }
  const readPaths = grantedPaths(options.readPaths)
  const writePaths = grantedPaths(options.writePaths)
  const plugin: ScopedToolPlugin = { id: "aboiteau.hybrid-workspace-tools", async setup(ctx) {
    await ctx.tool.transform(tools => {
      tools.add({
        name: workspaceToolNames.head,
        description: "Read the current workspace revision id.",
        options: { codemode: true },
        input: { type: "object", properties: {}, additionalProperties: false },
        async execute(raw, context) {
          if (!record(raw) || Object.keys(raw).length !== 0) throw new TypeError("workspace tool: head takes no arguments")
          boundedID(await options.operationID(openCodeToolIdentity(context)), "operation id")
          const result = await postWorkspace(options.workspace, "workspace-head", {}, context)
          if (!record(result) || typeof result.revisionID !== "string" || !uuid.test(result.revisionID)) {
            throw new Error("workspace returned an invalid head")
          }
          return { content: toolText({ revisionID: result.revisionID }) }
        },
      })
      if (readPaths.length) tools.add(readFileTool(options, readPaths))
      if (!writePaths.length) return
      tools.add({
        name: workspaceToolNames.editResult,
        description: "Inspect this operation's queued or interrupted edit using its candidate revision.",
        options: { codemode: true },
        input: { type: "object", properties: { candidateRevision: { type: "string" } }, required: ["candidateRevision"], additionalProperties: false },
        async execute(raw, context) { return { content: toolText(await editReceipt(options, raw, context)) } },
      })
      tools.add({
        name: workspaceToolNames.discard,
        description: "Explicitly discard this operation's confirmed conflicting edit. Keeps immutable history; never changes the head or cancels queued work.",
        options: { codemode: true },
        input: { type: "object", properties: { candidateRevision: { type: "string" } }, required: ["candidateRevision"], additionalProperties: false },
        async execute(raw, context) { return { content: toolText(await editReceipt(options, raw, context, true)) } },
      })
      tools.add({
        name: workspaceToolNames.edit,
        description: "Atomically edit one or both granted text files against the named expected revision.",
        options: { codemode: true },
        input: {
          type: "object",
          properties: {
            expectedRevision: { type: "string" },
            edits: {
              type: "array", minItems: 1, maxItems: WORKSPACE_TOOL_LIMITS.maxEdits,
              items: {
                type: "object",
                properties: {
                  path: { type: "string", enum: writePaths },
                  text: { type: "string", maxLength: WORKSPACE_TOOL_LIMITS.maxEditFileBytes },
                  executable: { type: "boolean" },
                },
                required: ["path", "text"], additionalProperties: false,
              },
            },
          },
          required: ["expectedRevision", "edits"], additionalProperties: false,
        },
        async execute(raw: unknown, context: unknown) {
          const input = checkedEditInput(raw, writePaths)
          return { content: toolText(await resolveEdit(options, input, context)) }
        },
      })
    })
  } }
  return plugin
}
