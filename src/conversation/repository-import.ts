import { repositoryImportBackend as backend } from "../blood/api-repository-import"
import { readBoundedJsonResponse } from "../http-json"
import type { ConversationStore } from "../state"
import {
  WorkspaceRepositoryConflictError, WorkspaceRepositoryImportUnavailableError,
  type WorkspaceRepositoryBinding, type WorkspaceRepositoryImportIdentity, type WorkspaceRepositoryReceipt,
} from "../workspace-repository"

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
  binding: WorkspaceRepositoryReceipt
}

function throwImportError(kind: string, detail: string): never {
  if (kind === "unavailable") throw new WorkspaceRepositoryImportUnavailableError()
  if (detail.length > 0) throw new WorkspaceRepositoryConflictError(detail)
  throw new WorkspaceRepositoryConflictError()
}

async function verifyRevision(gate: {
  expectedInput: string
  revisionID: string
  mismatchDetail: string
}): Promise<void> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(gate.expectedInput)))
  const digestHex = [...digest].map(value => value.toString(16).padStart(2, "0")).join("")
  const verified = backend.repositoryImportVerifyRevision({
    digestHex,
    revisionID: gate.revisionID,
    mismatchDetail: gate.mismatchDetail,
  })
  if (!verified.ok) throwImportError("conflict", verified.detail)
}

async function requestImport(options: {
  importer: Importer
  peerToken: string | undefined
  tenantID: string
  conversationID: string
  binding: WorkspaceRepositoryBinding
}): Promise<ImportResponse> {
  const plan = backend.repositoryImportRequestPlan({
    tenantID: options.tenantID,
    conversationID: options.conversationID,
    peerToken: options.peerToken ?? "",
    binding: options.binding,
  })
  if (!plan.ok) throw new WorkspaceRepositoryConflictError()
  const authorization = plan.authorization
  const contentType = plan.contentType
  const request: RequestInit = {
    method: plan.method,
    headers: { authorization, "content-type": contentType },
    body: plan.body,
    signal: AbortSignal.timeout(plan.timeoutMs),
    redirect: plan.redirect,
  }
  let response: Response
  try {
    response = await options.importer.fetch(plan.path, request)
  } catch {
    throw new WorkspaceRepositoryImportUnavailableError()
  }
  const status = backend.repositoryImportStatusGate({ status: response.status })
  if (status.action !== "parse") {
    await response.body?.cancel().catch(() => {})
    throwImportError(status.errorKind, status.detail)
  }
  try {
    const parsed = backend.repositoryImportParseResponse({
      value: await readBoundedJsonResponse(response, plan.maxResponseBytes, plan.readTimeoutMs),
    })
    if (!parsed.ok) throwImportError(parsed.errorKind, parsed.detail)
    return JSON.parse(parsed.responseJson) as ImportResponse
  } catch (error) {
    if (!(error instanceof WorkspaceRepositoryConflictError)) throw new WorkspaceRepositoryImportUnavailableError()
    throw error
  }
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
  const gate = backend.repositoryImportStateGate({
    bindingPresent: state.workspaceRepository !== undefined,
    binding: state.workspaceRepository,
    importPresent: state.workspaceRepositoryImport !== undefined,
    importIdentity: state.workspaceRepositoryImport,
    importerPresent: options.importer !== undefined,
    tenantID: options.tenantID,
    conversationID: options.conversationID,
    peerToken: options.peerToken,
  })
  if (gate.action === "done") return
  if (gate.action === "error") throwImportError(gate.errorKind, gate.detail)
  if (gate.action === "verify_identity") {
    await verifyRevision(gate)
    return
  }
  if (gate.action !== "request") throw new WorkspaceRepositoryConflictError()
  const importer = options.importer
  if (!importer) throw new WorkspaceRepositoryImportUnavailableError()
  const binding = JSON.parse(gate.bindingJson) as WorkspaceRepositoryBinding
  const imported = await requestImport({
    importer,
    peerToken: options.peerToken,
    tenantID: options.tenantID,
    conversationID: options.conversationID,
    binding,
  })
  const receiptGate = backend.repositoryImportReceiptGate({
    imported,
    binding,
    tenantID: options.tenantID,
    conversationID: options.conversationID,
  })
  if (receiptGate.action === "error") throwImportError(receiptGate.errorKind, receiptGate.detail)
  await verifyRevision(receiptGate)
  const receipt = JSON.parse(receiptGate.receiptJson) as WorkspaceRepositoryReceipt
  const identity = JSON.parse(receiptGate.identityJson) as WorkspaceRepositoryImportIdentity
  const acknowledged = await options.store.acknowledgeWorkspaceRepositoryImport(receipt, identity)
  const persist = backend.repositoryImportPersistGate({ acknowledged })
  if (!persist.ok) throwImportError(persist.errorKind, persist.detail)
}
