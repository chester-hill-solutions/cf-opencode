import { bearerAuthorized } from "./src/control-auth"
import { isAbsolute, resolve } from "node:path"
import {
  parseWorkspaceRepositoryBinding,
  sameWorkspaceRepositorySelection,
  type WorkspaceRepositoryBinding,
} from "./src/workspace-repository"
import { parseWorkspaceIdentity, parseWorkspaceReadiness, type WorkspaceReadiness } from "./stow-workspace"
import { executeRepositoryAction, WorkspaceRepositoryHost } from "./workspace-repository"
import { importWorkspaceRepository } from "./workspace-repository-import"
import { stowWorkspaceRepositoryImportStore } from "./workspace-repository-import-stow"
import type { WorkspaceObjectAPI } from "./runtime/stow/workspace.mjs"

export interface WorkspaceRepositoryImportScope {
  publisher?: WorkspaceObjectAPI
  workspace: string
  stateRoot: string
  runDir: string
  readiness: WorkspaceReadiness
  binding: WorkspaceRepositoryBinding
  authorization?: () => string
  perform?: (action: Parameters<typeof executeRepositoryAction>[0]) => ReturnType<typeof executeRepositoryAction>
}

export interface WorkspaceRepositoryImportIdentity {
  tenantID: string
  conversationID: string
}

export interface WorkspaceRepositoryImportScopeResolver {
  resolve(identity: WorkspaceRepositoryImportIdentity): Promise<WorkspaceRepositoryImportScope | undefined>
}

type ImportRequest = {
  schemaVersion: 1
  tenantID: string
  conversationID: string
  binding: WorkspaceRepositoryBinding
}

const REQUEST_KEYS = ["schemaVersion", "tenantID", "conversationID", "binding"]
const MAX_REQUEST_BYTES = 8 * 1024
const validID = /^[a-z0-9][a-z0-9_-]{0,255}$/i
const locks = new Map<string, Promise<void>>()
export const WORKSPACE_REPOSITORY_IMPORT_PATH = "/workspace/repository/import"

function parseID(value: unknown): value is string {
  return typeof value === "string" && validID.test(value)
}

async function readRequestBytes(request: Request): Promise<Uint8Array> {
  if (!request.body) throw new TypeError("request body is required")
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      bytes += part.value.byteLength
      if (bytes > MAX_REQUEST_BYTES) throw new TypeError("request is too large")
      chunks.push(part.value)
    }
  } finally { void reader.cancel().catch(() => {}) }
  return joinBytes(chunks, bytes)
}

function parseRequest(bytes: Uint8Array): ImportRequest {
  const input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("invalid import request")
  const record = input as Record<string, unknown>
  if (Object.keys(record).length !== REQUEST_KEYS.length || REQUEST_KEYS.some(key => !Object.hasOwn(record, key)) ||
    record.schemaVersion !== 1 || !parseID(record.tenantID) || !parseID(record.conversationID)) {
    throw new TypeError("invalid import request")
  }
  return {
    schemaVersion: 1,
    tenantID: record.tenantID,
    conversationID: record.conversationID,
    binding: parseWorkspaceRepositoryBinding(record.binding),
  }
}

async function readRequest(request: Request): Promise<ImportRequest> {
  return parseRequest(await readRequestBytes(request))
}

function joinBytes(chunks: Uint8Array[], length: number): Uint8Array {
  const joined = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.byteLength }
  return joined
}

function bindingsMatch(requested: WorkspaceRepositoryBinding, configured: WorkspaceRepositoryBinding): boolean {
  return requested.bindingID === configured.bindingID && sameWorkspaceRepositorySelection(requested, configured) &&
    (requested.status === "pending" || configured.status === "pending" || requested.baseCommit === configured.baseCommit)
}

function validatedReadiness(scope: WorkspaceRepositoryImportScope): WorkspaceReadiness {
  if (scope.readiness.root !== scope.workspace) throw new TypeError("Stow workspace scope mismatch")
  const identity = parseWorkspaceIdentity(scope.readiness, {
    root: scope.workspace,
    registryDir: scope.readiness.registry_dir,
    bucket: scope.readiness.bucket,
  })
  return parseWorkspaceReadiness(scope.readiness, identity)
}

function workspaceLockKey(scope: WorkspaceRepositoryImportScope): string {
  const paths = [scope.workspace, scope.stateRoot, scope.runDir]
  if (paths.some(path => !isAbsolute(path) || resolve(path) !== path)) throw new TypeError("import scope paths must be canonical")
  return JSON.stringify(paths)
}

function stowLockKey(readiness: WorkspaceReadiness): string {
  return JSON.stringify([readiness.endpoint, readiness.bucket])
}

async function withScopeLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>(resolve => { release = resolve })
  locks.set(key, current)
  await previous
  try { return await operation() }
  finally {
    release()
    if (locks.get(key) === current) locks.delete(key)
  }
}

function response(status: number, body: Record<string, unknown>): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } })
}

async function importForScope(input: ImportRequest, scope: WorkspaceRepositoryImportScope): Promise<Response> {
  const readiness = validatedReadiness(scope)
  const host = new WorkspaceRepositoryHost({
    workspace: scope.workspace,
    stateRoot: scope.stateRoot,
    runDir: scope.runDir,
    ...(scope.authorization ? { authorization: scope.authorization } : {}),
    perform: action => scope.perform ? scope.perform(action) : executeRepositoryAction(action),
  })
  host.configure(scope.binding)
  // Setup may predate the first clone. A bound caller can reuse the original
  // selection only while the host's protected receipt confirms that exact base.
  if (scope.binding.status === "pending" && input.binding.status === "bound") {
    try { host.boundReceipt(input.binding) }
    catch { return response(404, { error: "repository import scope is unavailable" }) }
  }
  const imported = await importWorkspaceRepository({
    host,
    workspace: scope.workspace,
    store: stowWorkspaceRepositoryImportStore(readiness, scope.publisher),
  })
  return response(200, {
    schemaVersion: 1,
    tenantID: input.tenantID,
    conversationID: input.conversationID,
    bindingID: imported.binding.bindingID,
    revisionID: imported.revisionID,
    commit: imported.commit,
    tree: imported.tree,
    snapshotSHA256: imported.snapshotSHA256,
    reused: imported.reused,
    binding: imported.binding,
  })
}

/**
 * Private service endpoint for the Conversation host. Scope lookup owns paths,
 * bindings, Git credentials and Stow credentials; callers supply only durable
 * Conversation identity and the selection already held by that Conversation.
 */
export function createWorkspaceRepositoryImportHandler(options: {
  peerToken: string
  scopes: WorkspaceRepositoryImportScopeResolver
}) {
  if (!options.peerToken) throw new TypeError("private peer token is required")
  return async function handle(request: Request): Promise<Response> {
    if (!bearerAuthorized(request.headers.get("authorization"), options.peerToken)) return new Response(null, { status: 401 })
    const url = new URL(request.url)
    if (url.pathname !== WORKSPACE_REPOSITORY_IMPORT_PATH || url.search) return new Response(null, { status: 404 })
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } })
    let input: ImportRequest
    try { input = await readRequest(request) }
    catch { return response(400, { error: "invalid repository import request" }) }
    try {
      const identity = { tenantID: input.tenantID, conversationID: input.conversationID }
      const scope = await options.scopes.resolve(identity)
      if (!scope || !bindingsMatch(input.binding, parseWorkspaceRepositoryBinding(scope.binding))) {
        return response(404, { error: "repository import scope is unavailable" })
      }
      const readiness = validatedReadiness(scope)
      return await withScopeLock(stowLockKey(readiness), () =>
        withScopeLock(workspaceLockKey(scope), () => importForScope(input, scope)))
    } catch {
      return response(503, { code: "WORKSPACE_REPOSITORY_IMPORT_UNKNOWN" })
    }
  }
}
