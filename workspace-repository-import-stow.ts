import { signedRequest } from "./runtime/stow/s3-signing"
import { createWorkspace, readWorkspaceHead, readWorkspaceRevision, type WorkspaceObjectAPI } from "./runtime/stow/workspace.mjs"
import type { WorkspaceReadiness } from "./stow-workspace"
import type { WorkspaceRepositoryImportStore } from "./workspace-repository-import"

const MAX_OBJECT_BYTES = 1024 * 1024

class StowRequestError extends Error {
  constructor(readonly status: number) { super(`Stow request failed (${status})`) }
}

function validateKey(key: string): void {
  if (!/^[A-Za-z0-9/_-]{1,512}$/.test(key) || key.startsWith("/") || key.includes("//") || key.split("/").some(part => part === "." || part === "..")) {
    throw new TypeError("invalid internal Stow object key")
  }
}

function missing(error: unknown): boolean {
  return error instanceof StowRequestError && error.status === 404
}

function precondition(error: unknown): boolean {
  return error instanceof StowRequestError && (error.status === 409 || error.status === 412)
}

async function readBody(response: Response) {
  const reader = response.body?.getReader()
  if (!reader) throw new Error("Stow response body is missing")
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      length += part.value.byteLength
      if (length > MAX_OBJECT_BYTES) throw new Error("Stow object exceeds the import read limit")
      chunks.push(part.value)
    }
  } finally { void reader.cancel().catch(() => {}) }
  const data = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.byteLength }
  const etag = response.headers.get("etag")
  if (!etag) throw new Error("Stow response lacks an ETag")
  // Logical backups compare the stored media type as well as the object bytes.
  return { data, etag, contentType: response.headers.get("content-type") ?? undefined }
}

async function signedFetch(readiness: WorkspaceReadiness, method: "GET" | "PUT", key: string, options: {
  body?: Uint8Array; ifMatch?: string; ifNoneMatch?: string; contentType?: string
}): Promise<Response> {
  const body = options.body ?? new Uint8Array()
  const signed = signedRequest({
    endpoint: readiness.endpoint,
    region: readiness.region,
    bucket: readiness.bucket,
    access_key_id: readiness.access_key_id,
    secret_access_key: readiness.secret_access_key,
  }, method, key, {
    body,
    headers: {
      ...(method === "PUT" ? { "content-type": options.contentType ?? "application/octet-stream" } : {}),
      ...(options.ifMatch !== undefined ? { "if-match": options.ifMatch } : {}),
      ...(options.ifNoneMatch !== undefined ? { "if-none-match": options.ifNoneMatch } : {}),
    },
  })
  const headers = { ...signed.headers }
  delete headers.host
  let response: Response
  try {
    response = await fetch(new URL(signed.path, readiness.endpoint), {
      method, headers,
      ...(method === "PUT" ? { body: new Blob([body]) } : {}), redirect: "manual", signal: AbortSignal.timeout(10_000),
    })
  } catch { throw new Error("Stow request did not complete") }
  return response
}

async function request(readiness: WorkspaceReadiness, method: "GET" | "PUT", key: string, options: {
  body?: Uint8Array; ifMatch?: string; ifNoneMatch?: string; contentType?: string
} = {}) {
  const response = await signedFetch(readiness, method, key, options)
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new StowRequestError(response.status)
  }
  if (method === "PUT") {
    await response.body?.cancel().catch(() => {})
    return { etag: response.headers.get("etag") ?? undefined }
  }
  return readBody(response)
}

export function stowWorkspaceObjectAPI(readiness: WorkspaceReadiness): WorkspaceObjectAPI {
  return {
    async get(key) {
      validateKey(key)
      return request(readiness, "GET", key) as Promise<{ data: Uint8Array; etag: string }>
    },
    async put(key, value, options) {
      validateKey(key)
      if (value.byteLength > MAX_OBJECT_BYTES) throw new Error("Stow object exceeds the import write limit")
      try { await request(readiness, "PUT", key, { body: value, ...options }) }
      catch (error) {
        if (precondition(error)) throw Object.assign(new Error("Stow conditional write conflicted"), { code: "precondition_failed" })
        throw error
      }
    },
  }
}

/** Adapt the validated local Stow credentials to the immutable workspace API. */
export function stowWorkspaceRepositoryImportStore(readiness: WorkspaceReadiness, api = stowWorkspaceObjectAPI(readiness)): WorkspaceRepositoryImportStore {
  return {
    async create(files, candidateRevisionID) {
      const result = await createWorkspace(api, files, candidateRevisionID)
      return result.status === "committed"
        ? { status: result.status, revisionID: result.revisionID }
        : { status: result.status }
    },
    async head() {
      try { return (await readWorkspaceHead(api)).revisionID }
      catch (error) { if (missing(error)) return null; throw error }
    },
    async read(revisionID) { return readWorkspaceRevision(api, revisionID) },
  }
}
