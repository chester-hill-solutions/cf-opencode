import { parseWorkspaceCheckArgv, WorkspaceCheckValidationError } from "./workspace-check"

/** Server-owned browser request boundary for one exact committed revision. */
export const WORKSPACE_CHECK_REQUEST_PATH = "/workspace/checks"
export const WORKSPACE_BROWSER_CHECK_HEADER = "x-work-browser-check"

export interface BrowserWorkspaceCheckRequest {
  idempotencyKey: string
  bindingID: string
  commit: string
  tree: string
  argv: string[]
}

const keys = ["idempotencyKey", "bindingID", "commit", "tree", "argv"]
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

function invalid(): never { throw new WorkspaceCheckValidationError() }

function strictRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid()
  const record = value as Record<string, unknown>
  if (Object.keys(record).length !== keys.length || keys.some(key => !Object.hasOwn(record, key))) return invalid()
  return record
}

function stringField(value: unknown, pattern: RegExp): string {
  return typeof value === "string" && pattern.test(value) ? value : invalid()
}

/** Strict browser input: collector image, timeout and check target are never client fields. */
export function parseBrowserWorkspaceCheckRequest(value: unknown): BrowserWorkspaceCheckRequest {
  const record = strictRecord(value)
  const argv = parseWorkspaceCheckArgv(record.argv)
  const commit = stringField(record.commit, oid), tree = stringField(record.tree, oid)
  if (commit.length !== tree.length) return invalid()
  return {
    idempotencyKey: stringField(record.idempotencyKey, uuid),
    bindingID: stringField(record.bindingID, uuid), commit, tree, argv,
  }
}
