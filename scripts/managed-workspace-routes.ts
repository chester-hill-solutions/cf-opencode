import { bearerAuthorized } from "../src/control-auth"
import { parseObjectJson } from "../src/http-json"
import { checkedEditText, WORKSPACE_TOOL_LIMITS } from "../src/workspace-file-limits"
import { validateWorkspaceRevisionPath } from "../src/workspace-revision-snapshot"
import {
  applyWorkspaceEdits, readWorkspaceFile, readWorkspaceHead, reconcileWorkspaceEdit,
  type WorkspaceObjectAPI,
} from "../runtime/stow/workspace.mjs"

type Fields = Record<string, unknown>

function keys(input: Fields, names: string[]) {
  if (names.length !== Object.keys(input).length || names.some(name => !Object.hasOwn(input, name))) {
    throw new TypeError("Invalid workspace request fields")
  }
}

function revision(value: unknown): string {
  if (typeof value !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)) {
    throw new TypeError("Invalid workspace revision")
  }
  return value
}

function editItem(item: unknown) {
  if (!item || typeof item !== "object" || Array.isArray(item)) throw new TypeError("Invalid workspace edit")
  const input = item as Fields
  keys(input, input.executable === undefined ? ["data", "path"] : ["data", "path", "executable"])
  if (input.executable !== undefined && typeof input.executable !== "boolean") throw new TypeError("Invalid executable mode")
  const path = validateWorkspaceRevisionPath(input.path)
  const { text, size } = checkedEditText(input.data)
  return { edit: { path, data: text, ...(typeof input.executable === "boolean" && { executable: input.executable }) }, size }
}

function editOperation(input: Fields) {
  keys(input, ["expected", "edits", "candidate"])
  const expected = revision(input.expected), candidate = revision(input.candidate)
  if (expected === candidate || !Array.isArray(input.edits) || !input.edits.length || input.edits.length > WORKSPACE_TOOL_LIMITS.maxEdits) {
    throw new TypeError("Invalid workspace edit")
  }
  const items = input.edits.map(editItem)
  const edits = items.map(item => item.edit)
  if (new Set(edits.map(edit => edit.path.toLowerCase())).size !== edits.length ||
    items.reduce((sum, item) => sum + item.size, 0) > WORKSPACE_TOOL_LIMITS.maxEditBytes) throw new TypeError("Invalid edit set")
  return (api: WorkspaceObjectAPI) => applyWorkspaceEdits(api, expected, edits, candidate)
}

function fileOperation(input: Fields) {
  keys(input, ["revisionID", "path"])
  const revisionID = revision(input.revisionID), path = validateWorkspaceRevisionPath(input.path)
  return async (api: WorkspaceObjectAPI) => {
    const file = await readWorkspaceFile(api, revisionID, path)
    if (file && file.data.length > WORKSPACE_TOOL_LIMITS.maxReadBytes) throw new RangeError("File exceeds the tool read limit")
    return { revisionID, file: file ? { ...file, data: Array.from(file.data) } : null }
  }
}

function inspection(input: Fields) {
  keys(input, ["revisionID", "parentRevision"])
  const revisionID = revision(input.revisionID), parentRevision = revision(input.parentRevision)
  return async (api: WorkspaceObjectAPI) => ({ ...await reconcileWorkspaceEdit(api, { revisionID, parentRevision }), writes: 0 })
}

const operations = new Map<string, (input: Fields) => (api: WorkspaceObjectAPI) => Promise<object>>([
  ["/workspace-head", input => { keys(input, []); return readWorkspaceHead }],
  ["/workspace-file", fileOperation],
  ["/workspace-edit", editOperation],
  ["/workspace-inspect", inspection],
])

/** The private peer selects the workspace at install. OpenCode grants and the effect ledger remain with the caller. */
export async function managedWorkspaceRoute(request: Request, path: string, peer: string, api: () => WorkspaceObjectAPI) {
  const parse = operations.get(path)
  if (!parse) return new Response(null, { status: 404 })
  if (!bearerAuthorized(request.headers.get("authorization"), peer)) return new Response(null, { status: 401 })
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } })
  const parsed = await parseObjectJson(request)
  if (!parsed.ok) return new Response(null, { status: 400 })
  let operation
  try { operation = parse(parsed.value) }
  catch { return new Response(null, { status: 400 }) }
  try { return Response.json(await operation(api()), { headers: { "cache-control": "no-store" } }) }
  catch (error) { return new Response(null, { status: error instanceof RangeError ? 413 : 503 }) }
}
