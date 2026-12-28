import type { ConversationState } from "../conversation-state"
import { workspaceFileToolsBackend as backend } from "../blood/api-workspace-file-tools"
import type { WorkspaceFileResultPlanJson } from "../blood/api-workspace-file-tools"
import { readBoundedJsonResponse } from "../http-json"
import { WORKSPACE_TOOL_LIMITS } from "../workspace-file-limits"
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
  const plan = backend.dispatchedWorkspaceOperation({
    state: {
      turnID: state.turnID,
      sessionID: state.sessionID,
      budgetReservation: state.budgetReservation,
    },
    call: { sessionID: call.sessionID, messageID: call.messageID, callID: call.callID },
  })
  if (!plan.ok) throw new Error(plan.error)
  return plan.operationID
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

const encoder = new TextEncoder()

function sha256(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return crypto.subtle.digest("SHA-256", copy.buffer).then(value =>
    Array.from(new Uint8Array(value), byte => byte.toString(16).padStart(2, "0")).join(""))
}

function checkTypeError(error: string): never {
  throw new TypeError(error)
}

function checkError(error: string): never {
  throw new Error(error)
}

function checkedOperationID(activeID: unknown): string {
  const bounded = backend.workspaceFileBoundedId({ value: activeID, label: "operation id" })
  if (!bounded.ok) checkTypeError(bounded.error)
  return bounded.value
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
    throw new Error(backend.workspaceFilePostFailure({ operation, status: response.status }))
  }
  const parsed = await readBoundedJsonResponse(response, WORKSPACE_TOOL_LIMITS.maxResponseBytes, 15_000)
  const plan = backend.workspaceFileObservedResponse({ parsed })
  if (!plan.ok) throw new Error(plan.error)
  if (plan.observedPresent) return (parsed as Record<string, unknown>).observed
  return parsed
}

async function claimIntent(ledger: WorkspaceToolLedger, key: string, proposed: Intent): Promise<{ intent: Intent; created: boolean }> {
  return ledger.transaction(async transaction => {
    const current = await transaction.get<unknown>(key)
    const plan = backend.workspaceFileClaimPlan({ currentPresent: current !== undefined, current, proposed })
    if (!plan.ok) throw new Error(plan.error)
    if (plan.created) {
      await transaction.put(key, proposed)
      await transaction.put(plan.handleKey, key)
      return { intent: proposed, created: true }
    }
    if (await transaction.get(plan.handleKey) === undefined) await transaction.put(plan.handleKey, key)
    return { intent: current as Intent, created: false }
  })
}

function savedResult(intent: Intent): WorkspaceFileResultPlanJson | undefined {
  const stored = backend.workspaceFileValidateResult({ value: intent.result, intent })
  if (!stored.valid || !stored.terminal) return undefined
  if (intent.discarded && intent.result?.status === "conflict") {
    const result = { ...stored.result as EditResult, status: "discarded" }
    return { ...stored, result, text: JSON.stringify(result) }
  }
  return stored
}

async function saveResult(ledger: WorkspaceToolLedger, key: string, intent: Intent, result: WorkspaceFileResultPlanJson): Promise<WorkspaceFileResultPlanJson> {
  return ledger.transaction(async transaction => {
    const current = await transaction.get<Intent>(key)
    const plan = backend.workspaceFileSavePlan({ current, intent, result: result.result })
    if (!plan.ok || !current) throw new Error(plan.error)
    const saved = savedResult(current)
    if (saved) return saved
    if (result.terminal) await transaction.put(key, plan.value)
    return result
  })
}

async function resultIntent(options: WorkspaceToolsPluginOptions, key: string, intent: Intent, context: unknown): Promise<WorkspaceFileResultPlanJson> {
  toolSignal(context)
  return savedResult(intent) ?? saveResult(options.ledger, key, intent, await inspectIntent(options.workspace, intent, context))
}

async function inspectIntent(workspace: WorkspaceStub, intent: Intent, context: unknown): Promise<WorkspaceFileResultPlanJson> {
  try {
    const request = backend.workspaceFileInspectPlan({ intent })
    const value = await postWorkspace(workspace, request.operation, request.payload, context)
    return backend.workspaceFileInspectResult({ value, intent })
  } catch {
    return backend.workspaceFileUnknownResult({ intent })
  }
}

async function resolveEdit(
  options: WorkspaceToolsPluginOptions,
  input: EditInput,
  canonical: string,
  context: unknown,
): Promise<WorkspaceFileResultPlanJson> {
  const identity = openCodeToolIdentity(context)
  const [activeID, inputDigest] = await Promise.all([
    options.operationID(identity),
    sha256(encoder.encode(canonical)),
  ])
  const operationID = checkedOperationID(activeID)
  const material = backend.workspaceFileToolLedgerMaterial({
    operationID,
    sessionID: identity.sessionID,
    messageID: identity.messageID,
    callID: identity.callID,
  })
  const [digest, turnID] = await Promise.all([sha256(encoder.encode(material)), options.editTurnID?.(identity, operationID)])
  const key = `workspace-tool:v1:${digest}`
  const proposed = backend.workspaceFileProposedIntent({
    operationID,
    sessionID: identity.sessionID,
    messageID: identity.messageID,
    callID: identity.callID,
    inputDigest,
    candidateID: crypto.randomUUID(),
    expectedRevision: input.expectedRevision,
  }) as Intent
  if (turnID) proposed.turnID = turnID
  toolSignal(context)
  const claimed = await claimIntent(options.ledger, key, proposed)
  if (!claimed.created) return resultIntent(options, key, claimed.intent, context)
  // A refused post-claim edit leaves its original intent for inspection only.
  if (options.editTurnID && await options.editTurnID(identity, operationID) !== turnID) {
    throw new Error("Workspace edit turn changed")
  }
  try {
    const request = backend.workspaceFileEditRequest({
      expectedRevision: input.expectedRevision,
      edits: input.edits,
      candidate: claimed.intent.candidateID,
    })
    const value = await postWorkspace(options.workspace, request.operation, request.payload, context)
    const result = backend.workspaceFileEditResponse({ value, intent: claimed.intent })
    return await saveResult(options.ledger, key, claimed.intent, result)
  } catch {
    toolSignal(context)
    return resultIntent(options, key, claimed.intent, context)
  }
}

async function discardConflict(options: WorkspaceToolsPluginOptions, tx: LedgerTransaction, intent: Intent,
  { call, turnID, key, context }: { call: ToolIdentity; turnID?: string; key: string; context: unknown }) {
  if (!savedResult(intent) || intent.result?.status !== "conflict") throw new Error("Inspect a confirmed conflict before discarding")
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
  const parsed = backend.workspaceFileObserveInput(raw)
  if (!parsed.ok) checkTypeError(parsed.error)
  const candidate = parsed.value
  const call = openCodeToolIdentity(context)
  const { sessionID } = call
  const operationID = checkedOperationID(await options.operationID(call))
  const turnID = discard ? await options.editTurnID?.(call, operationID) : undefined
  const receipt = await options.ledger.transaction(async tx => {
    const handleKey = backend.workspaceFileEditHandleKey({ operationID, sessionID, candidateID: candidate })
    const key = await tx.get<string>(handleKey)
    const keyGate = backend.workspaceFileReceiptKey({ key })
    if (!keyGate.ok) checkError(keyGate.error)
    const receiptKey = key as string
    const intent = await tx.get<Intent>(receiptKey)
    const intentGate = backend.workspaceFileReceiptIntent({ intent, operationID, sessionID, candidate })
    if (!intentGate.ok || !intent) checkError(intentGate.error)
    if (discard && !intent.discarded) {
      return { key: receiptKey, intent: await discardConflict(options, tx, intent, { call, turnID, key: receiptKey, context }) }
    }
    return { key: receiptKey, intent }
  })
  return resultIntent(options, receipt.key, receipt.intent, context)
}

function executeHead(options: WorkspaceToolsPluginOptions): ScopedTool["execute"] {
  return async (raw, context) => {
    const input = backend.workspaceFileHeadInput(raw)
    if (!input.ok) checkTypeError(input.error)
    checkedOperationID(await options.operationID(openCodeToolIdentity(context)))
    const result = await postWorkspace(options.workspace, input.operation, input.payload, context)
    const response = backend.workspaceFileHeadResult({ result })
    if (!response.ok) checkError(response.error)
    return { content: response.content }
  }
}

function executeRead(options: WorkspaceToolsPluginOptions, readPaths: readonly string[]): ScopedTool["execute"] {
  return async (raw, context) => {
    const input = backend.workspaceFileReadInput(raw, readPaths)
    if (!input.ok) checkTypeError(input.error)
    checkedOperationID(await options.operationID(openCodeToolIdentity(context)))
    const result = await postWorkspace(options.workspace, input.operation, input.payload, context)
    const response = backend.workspaceFileReadResult({
      input: { revisionID: input.revisionID, path: input.path },
      result,
    })
    if (!response.ok) {
      if (response.errorKind === "type") checkTypeError(response.error)
      checkError(response.error)
    }
    return { content: response.content }
  }
}

function executeEditResult(options: WorkspaceToolsPluginOptions, discard = false): ScopedTool["execute"] {
  return async (raw, context) => {
    const result = await editReceipt(options, raw, context, discard)
    return { content: result.text }
  }
}

function executeEdit(options: WorkspaceToolsPluginOptions, writePaths: readonly string[]): ScopedTool["execute"] {
  return async (raw, context) => {
    const input = backend.workspaceFileEditInput(raw, writePaths)
    if (!input.ok) checkTypeError(input.error)
    const editInput: EditInput = {
      expectedRevision: input.expectedRevision,
      edits: input.edits.map(edit => ({
        path: edit.path,
        text: edit.text,
        ...(edit.hasExecutable ? { executable: edit.executable } : {}),
      })),
    }
    const result = await resolveEdit(options, editInput, input.canonical, context)
    return { content: result.text }
  }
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
    execute: executeRead(options, readPaths),
  }
}

function optionProperty(value: unknown, key: string): unknown {
  return value === null || value === undefined ? undefined : Reflect.get(Object(value), key)
}

/** Bind CodeMode file tools to one server-selected workspace and durable intent ledger. */
export function createWorkspaceToolsPlugin(options: WorkspaceToolsPluginOptions) {
  const gate = backend.workspaceFilePluginGate({
    present: Boolean(options),
    workspaceFetch: typeof optionProperty(optionProperty(options, "workspace"), "fetch") === "function",
    ledgerTransaction: typeof optionProperty(optionProperty(options, "ledger"), "transaction") === "function",
    operationID: typeof optionProperty(options, "operationID") === "function",
  })
  if (!gate.ok) checkTypeError(gate.error)
  const readGrant = backend.workspaceFileGrantedPaths(options.readPaths)
  if (!readGrant.ok) checkTypeError(readGrant.error)
  const readPaths: readonly string[] = Object.freeze(readGrant.paths)
  const writeGrant = backend.workspaceFileGrantedPaths(options.writePaths)
  if (!writeGrant.ok) checkTypeError(writeGrant.error)
  const writePaths: readonly string[] = Object.freeze(writeGrant.paths)
  const plugin: ScopedToolPlugin = { id: "aboiteau.hybrid-workspace-tools", async setup(ctx) {
    await ctx.tool.transform(tools => {
      // Keep the public registrations explicit for the portable workflow inventory.
      const { "tools": descriptors } = backend.workspaceFileRegistrationPlan({ readPaths, writePaths })
      const descriptor = (kind: "head" | "editResult" | "edit") => {
        const found = descriptors.find(item => item.kind === kind)
        if (!found || found.name !== workspaceToolNames[kind]) throw new Error("Workspace tool manifest mismatch")
        return found
      }
      const head = descriptor("head")
      tools.add({
        name: workspaceToolNames.head, description: head.description, options: head.options,
        input: head.input, execute: executeHead(options),
      })
      if (readPaths.length) tools.add(readFileTool(options, readPaths))
      if (!writePaths.length) return
      const receipt = descriptor("editResult")
      tools.add({
        name: workspaceToolNames.editResult, description: receipt.description, options: receipt.options,
        input: receipt.input, execute: executeEditResult(options),
      })
      tools.add({
        name: workspaceToolNames.discard,
        description: "Explicitly discard this operation's confirmed conflicting edit. Keeps immutable history; never changes the head or cancels queued work.",
        options: receipt.options, input: receipt.input, execute: executeEditResult(options, true),
      })
      const edit = descriptor("edit")
      tools.add({
        name: workspaceToolNames.edit, description: edit.description, options: edit.options,
        input: edit.input, execute: executeEdit(options, writePaths),
      })
    })
  } }
  return plugin
}
