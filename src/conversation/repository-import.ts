import { parseWorkspaceRepositoryBinding, parseWorkspaceRepositoryImportIdentity, parseWorkspaceRepositoryReceipt,
  WorkspaceRepositoryConflictError, WorkspaceRepositoryImportUnavailableError, type WorkspaceRepositoryImportIdentity } from "../workspace-repository"
import type { ConversationStore } from "../state"
import { readBoundedJsonResponse } from "../http-json"

const IMPORT_PATH = "https://workspace-importer/workspace/repository/import"
/** Clone + snapshot of a large base tree legitimately takes minutes on the
 * importer; the snapshot is cached per binding, so retries reuse it. */
const IMPORT_FETCH_TIMEOUT_MS = 1_200_000
const MAX_RESPONSE_BYTES = 4096
const gitObjectID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const sha256 = /^[0-9a-f]{64}$/
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

type Importer = { fetch(input: Request | string | URL, init?: RequestInit): Promise<Response> }
type ImportStore = Pick<ConversationStore, "get" | "acknowledgeWorkspaceRepositoryImport">

interface ImportResponse {
  tenantID: string
  conversationID: string
  bindingID: string
  revisionID: string
  commit: string
  tree: string
  snapshotSHA256: string
  reused: boolean
  binding: ReturnType<typeof parseWorkspaceRepositoryReceipt>
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function exactRecord(value: unknown, keys: string[]): Record<string, unknown> {
  if (!record(value) || Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) {
    throw new WorkspaceRepositoryConflictError("repository importer returned an invalid receipt")
  }
  return value
}

async function expectedRevisionID(binding: ReturnType<typeof parseWorkspaceRepositoryReceipt>, commit: string, tree: string, snapshotSHA256: string): Promise<string> {
  const identity = JSON.stringify({ schemaVersion: 1, binding, commit, tree, snapshotSHA256 })
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity)))
  digest[6] = ((digest[6] ?? 0) & 0x0f) | 0x80
  digest[8] = ((digest[8] ?? 0) & 0x3f) | 0x80
  const hex = [...digest.subarray(0, 16)].map(value => value.toString(16).padStart(2, "0")).join("")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function validResponseScope(raw: Record<string, unknown>): boolean {
  return raw.schemaVersion === 1 && typeof raw.tenantID === "string" && typeof raw.conversationID === "string" &&
    typeof raw.bindingID === "string" && uuid.test(raw.bindingID) && typeof raw.reused === "boolean"
}

function validResponseDigests(raw: Record<string, unknown>): boolean {
  return typeof raw.revisionID === "string" && uuid.test(raw.revisionID) &&
    typeof raw.commit === "string" && gitObjectID.test(raw.commit) && typeof raw.tree === "string" && gitObjectID.test(raw.tree) &&
    typeof raw.snapshotSHA256 === "string" && sha256.test(raw.snapshotSHA256)
}

function validResponseFields(raw: Record<string, unknown>): raw is Record<string, unknown> & ImportResponse {
  return validResponseScope(raw) && validResponseDigests(raw) && record(raw.binding)
}

function parseResponse(value: unknown): ImportResponse {
  const raw = exactRecord(value, ["schemaVersion", "tenantID", "conversationID", "bindingID", "revisionID", "commit", "tree", "snapshotSHA256", "reused", "binding"])
  if (!validResponseFields(raw)) {
    throw new WorkspaceRepositoryConflictError("repository importer returned an invalid receipt")
  }
  let binding: ReturnType<typeof parseWorkspaceRepositoryReceipt>
  try { binding = parseWorkspaceRepositoryReceipt(raw.binding) }
  catch { throw new WorkspaceRepositoryConflictError("repository importer returned an invalid receipt") }
  return {
    tenantID: raw.tenantID, conversationID: raw.conversationID, bindingID: raw.bindingID,
    revisionID: raw.revisionID, commit: raw.commit, tree: raw.tree, snapshotSHA256: raw.snapshotSHA256, reused: raw.reused,
    binding,
  }
}

function storedBinding(value: unknown): ReturnType<typeof parseWorkspaceRepositoryBinding> {
  try { return parseWorkspaceRepositoryBinding(value) }
  catch { throw new WorkspaceRepositoryConflictError() }
}

async function assertStoredIdentity(value: unknown, binding: ReturnType<typeof parseWorkspaceRepositoryBinding>): Promise<void> {
  let current: WorkspaceRepositoryImportIdentity
  try { current = parseWorkspaceRepositoryImportIdentity(value) }
  catch { throw new WorkspaceRepositoryConflictError() }
  if (binding.status !== "bound" || current.bindingID !== binding.bindingID || current.commit !== binding.baseCommit) {
    throw new WorkspaceRepositoryConflictError("repository import identity conflicts with the selected binding")
  }
  if (await expectedRevisionID(parseWorkspaceRepositoryReceipt(binding), current.commit, current.tree, current.snapshotSHA256) !== current.revisionID) {
    throw new WorkspaceRepositoryConflictError("repository import identity does not match its immutable revision")
  }
}

async function requestImport(options: { importer: Importer; peerToken: string; tenantID: string; conversationID: string; binding: ReturnType<typeof parseWorkspaceRepositoryBinding> }): Promise<ImportResponse> {
  let response: Response
  try {
    response = await options.importer.fetch(IMPORT_PATH, {
      method: "POST",
      headers: { authorization: `Bearer ${options.peerToken}`, "content-type": "application/json" },
      body: JSON.stringify({ schemaVersion: 1, tenantID: options.tenantID, conversationID: options.conversationID, binding: options.binding }),
      signal: AbortSignal.timeout(IMPORT_FETCH_TIMEOUT_MS),
      redirect: "manual",
    })
  } catch {
    throw new WorkspaceRepositoryImportUnavailableError()
  }
  if (isIndeterminateImportStatus(response.status)) {
    await response.body?.cancel().catch(() => {})
    throw new WorkspaceRepositoryImportUnavailableError()
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new WorkspaceRepositoryConflictError("trusted repository import was refused")
  }
  try { return parseResponse(await readBoundedJsonResponse(response, MAX_RESPONSE_BYTES, 5000)) }
  catch (error) {
    if (!(error instanceof WorkspaceRepositoryConflictError)) throw new WorkspaceRepositoryImportUnavailableError()
    throw error
  }
}

function isIndeterminateImportStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500
}

async function verifiedReceipt(options: {
  imported: ImportResponse
  binding: ReturnType<typeof parseWorkspaceRepositoryBinding>
  tenantID: string
  conversationID: string
}): Promise<ReturnType<typeof parseWorkspaceRepositoryReceipt>> {
  const { imported, binding } = options
  if (!matchesImportScope(imported, binding, options.tenantID, options.conversationID)) {
    throw new WorkspaceRepositoryConflictError("trusted repository import did not match the selected binding")
  }
  const receipt = imported.binding
  if (await expectedRevisionID(receipt, imported.commit, imported.tree, imported.snapshotSHA256) !== imported.revisionID) {
    throw new WorkspaceRepositoryConflictError("trusted repository import did not match the selected binding")
  }
  return receipt
}

function matchesImportScope(imported: ImportResponse, binding: ReturnType<typeof parseWorkspaceRepositoryBinding>, tenantID: string, conversationID: string): boolean {
  return imported.tenantID === tenantID && imported.conversationID === conversationID &&
    imported.bindingID === binding.bindingID && imported.binding.bindingID === binding.bindingID &&
    imported.binding.repository === binding.repository && imported.binding.baseBranch === binding.baseBranch &&
    imported.binding.workingBranch === binding.workingBranch && imported.binding.baseCommit === imported.commit &&
    (binding.status !== "bound" || imported.commit === binding.baseCommit)
}

/** Resolve a persisted repository binding through the trusted Stow import host. */
export async function prepareWorkspaceRepositoryImport(options: {
  importer?: Importer
  peerToken?: string
  store: ImportStore
  tenantID: string
  conversationID: string
}): Promise<void> {
  const state = await options.store.get()
  if (state.workspaceRepository === undefined) {
    if (state.workspaceRepositoryImport !== undefined) throw new WorkspaceRepositoryConflictError("repository import identity has no selected binding")
    return
  }
  const binding = storedBinding(state.workspaceRepository)
  if (state.workspaceRepositoryImport !== undefined) await assertStoredIdentity(state.workspaceRepositoryImport, binding)
  if (!options.importer) {
    if (binding.status === "pending") throw new WorkspaceRepositoryImportUnavailableError()
    return
  }
  if (state.workspaceRepositoryImport !== undefined) {
    return
  }
  if (!validScope(options.tenantID, options.conversationID) || !validPeerToken(options.peerToken)) {
    throw new WorkspaceRepositoryConflictError("trusted repository import scope is unavailable")
  }
  const imported = await requestImport({ importer: options.importer, peerToken: options.peerToken, tenantID: options.tenantID,
    conversationID: options.conversationID, binding })
  const receipt = await verifiedReceipt({ imported, binding, tenantID: options.tenantID, conversationID: options.conversationID })
  const identity: WorkspaceRepositoryImportIdentity = {
    schemaVersion: 1, bindingID: receipt.bindingID, revisionID: imported.revisionID,
    commit: imported.commit, tree: imported.tree, snapshotSHA256: imported.snapshotSHA256,
  }
  if (!await options.store.acknowledgeWorkspaceRepositoryImport(receipt, identity)) {
    throw new WorkspaceRepositoryConflictError("repository import identity could not be persisted")
  }
}

function validScope(tenantID: string, conversationID: string): boolean {
  return Boolean(tenantID && tenantID.length <= 256 && conversationID && conversationID.length <= 256)
}

function validPeerToken(value: string | undefined): value is string {
  return typeof value === "string" && value.length >= 16 && value.length <= 4096 && !/[\r\n]/.test(value)
}
