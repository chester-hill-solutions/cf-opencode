import type { ConversationState } from "../conversation-state"
import { backend } from "../blood/backend"
import type { WorkspaceFileResultPlanJson } from "../blood/api-workspace-file-tools"
import { readBoundedJsonResponse } from "../http-json"
import { WORKSPACE_TOOL_LIMITS } from "../workspace-file-limits"
import { openCodeToolIdentity, type ScopedTool, type ScopedToolPlugin } from "./native-check-tools"

const toolNames = backend.workspaceFileToolNames()
export const workspaceToolNames = Object.freeze({
  head: toolNames.head,
  read: toolNames.read,
  edit: toolNames.edit,
  editResult: toolNames.editResult,
}) as Readonly<{ head: "workspace_head"; read: "workspace_read_file"; edit: "workspace_edit_files"; editResult: "workspace_edit_result" }>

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
  result?: EditResult
}
type EditResult =
  | { status: "committed"; revisionID: string; parentRevision: string }
  | { status: "conflict"; candidateRevision: string; parentRevision: string; headRevision: string }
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

async function postWorkspace(workspace: WorkspaceStub, operation: string, payload: unknown): Promise<unknown> {
  const response = await workspace.fetch(new Request(`https://workspace/${operation}`, {
    method: "POST",
    signal: AbortSignal.timeout(15_000),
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

async function saveResult(ledger: WorkspaceToolLedger, key: string, intent: Intent, result: unknown): Promise<void> {
  await ledger.transaction(async transaction => {
    const current = await transaction.get<unknown>(key)
    const plan = backend.workspaceFileSavePlan({ current, intent, result })
    if (!plan.ok) throw new Error(plan.error)
    await transaction.put(key, plan.value)
  })
}

async function resultIntent(options: WorkspaceToolsPluginOptions, key: string, intent: Intent): Promise<WorkspaceFileResultPlanJson> {
  const stored = backend.workspaceFileValidateResult({ value: intent.result, intent })
  if (stored.valid && stored.terminal) return stored
  const recovered = await inspectIntent(options.workspace, intent)
  if (recovered.terminal) await saveResult(options.ledger, key, intent, recovered.result)
  return recovered
}

async function inspectIntent(workspace: WorkspaceStub, intent: Intent): Promise<WorkspaceFileResultPlanJson> {
  try {
    const request = backend.workspaceFileInspectPlan({ intent })
    const value = await postWorkspace(workspace, request.operation, request.payload)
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
  const key = `workspace-tool:v1:${await sha256(encoder.encode(material))}`
  const proposed = backend.workspaceFileProposedIntent({
    operationID,
    sessionID: identity.sessionID,
    messageID: identity.messageID,
    callID: identity.callID,
    inputDigest,
    candidateID: crypto.randomUUID(),
    expectedRevision: input.expectedRevision,
  }) as Intent
  const claimed = await claimIntent(options.ledger, key, proposed)
  if (!claimed.created) return resultIntent(options, key, claimed.intent)
  try {
    const request = backend.workspaceFileEditRequest({
      expectedRevision: input.expectedRevision,
      edits: input.edits,
      candidate: claimed.intent.candidateID,
    })
    const value = await postWorkspace(options.workspace, request.operation, request.payload)
    const result = backend.workspaceFileEditResponse({ value, intent: claimed.intent })
    if (result.terminal) await saveResult(options.ledger, key, claimed.intent, result.result)
    return result
  } catch {
    const result = await inspectIntent(options.workspace, claimed.intent)
    if (result.terminal) await saveResult(options.ledger, key, claimed.intent, result.result)
    return result
  }
}

async function observeEdit(options: WorkspaceToolsPluginOptions, raw: unknown, context: unknown): Promise<WorkspaceFileResultPlanJson> {
  const parsed = backend.workspaceFileObserveInput(raw)
  if (!parsed.ok) checkTypeError(parsed.error)
  const candidate = parsed.value
  const call = openCodeToolIdentity(context)
  const { sessionID } = call
  const operationID = checkedOperationID(await options.operationID(call))
  const receipt = await options.ledger.transaction(async tx => {
    const handleKey = backend.workspaceFileEditHandleKey({ operationID, sessionID, candidateID: candidate })
    const key = await tx.get<string>(handleKey)
    const keyGate = backend.workspaceFileReceiptKey({ key })
    if (!keyGate.ok) checkError(keyGate.error)
    const receiptKey = key as string
    const intent = await tx.get<Intent>(receiptKey)
    const intentGate = backend.workspaceFileReceiptIntent({ intent, operationID, sessionID, candidate })
    if (!intentGate.ok) checkError(intentGate.error)
    return { key: receiptKey, intent: intent as Intent }
  })
  return resultIntent(options, receipt.key, receipt.intent)
}

function executeHead(options: WorkspaceToolsPluginOptions): ScopedTool["execute"] {
  return async (raw, context) => {
    const input = backend.workspaceFileHeadInput(raw)
    if (!input.ok) checkTypeError(input.error)
    checkedOperationID(await options.operationID(openCodeToolIdentity(context)))
    const result = await postWorkspace(options.workspace, input.operation, input.payload)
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
    const result = await postWorkspace(options.workspace, input.operation, input.payload)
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

function executeEditResult(options: WorkspaceToolsPluginOptions): ScopedTool["execute"] {
  return async (raw, context) => {
    const result = await observeEdit(options, raw, context)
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

/** Bind CodeMode file tools to one server-selected workspace and durable intent ledger. */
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
      const registration = backend.workspaceFileRegistrationPlan({ readPaths, writePaths })
      for (const descriptor of registration.tools) {
        const execute = descriptor.kind === "head" ? executeHead(options)
          : descriptor.kind === "read" ? executeRead(options, readPaths)
          : descriptor.kind === "editResult" ? executeEditResult(options)
          : executeEdit(options, writePaths)
        tools.add({
          name: descriptor.name,
          description: descriptor.description,
          options: descriptor.options,
          input: descriptor.input,
          execute,
        })
      }
    })
  } }
  return plugin
}
