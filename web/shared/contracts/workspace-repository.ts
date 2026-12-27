import { uuid, oid as commit } from "../../../src/workspace-fields"
import type { WorkspaceRepositorySelection, BranchReference, WorkspaceRepositoryBinding, WorkspaceRepositoryReceipt } from "../../../src/workspace-repository"

export class WorkspaceRepositoryValidationError extends Error {
  readonly code = "INVALID_WORKSPACE_REPOSITORY"
  constructor() {
    super("Workspace repository metadata is invalid or unsupported.")
    this.name = "WorkspaceRepositoryValidationError"
  }
}

const selectionFields = ["repository", "baseBranch", "workingBranch"]
const bindingFields = [...selectionFields, "schemaVersion", "bindingID", "status", "baseCommit"]

function fields(value: unknown, expected: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new WorkspaceRepositoryValidationError()
  const record = value as Record<string, unknown>
  if (Object.keys(record).length !== expected.length || expected.some(key => !Object.hasOwn(record, key))) {
    throw new WorkspaceRepositoryValidationError()
  }
  return record
}

function branch(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(value) ||
    /^refs\//i.test(value) || /^HEAD$/i.test(value) || value.includes("..") || value.endsWith(".") ||
    value.split("/").some(part => !part || part.startsWith(".") || /\.lock$/i.test(part))) {
    throw new WorkspaceRepositoryValidationError()
  }
  return value
}

function validRepositoryName(name: string) {
  return name.length > 0 && name.length <= 100 && !name.endsWith(".") && !/\.git$/i.test(name)
}

function repository(value: unknown): string {
  if (typeof value !== "string" || value.length > 256) throw new WorkspaceRepositoryValidationError()
  const match = /^https:\/\/github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)\/([A-Za-z0-9_.-]{1,104})\/?$/i.exec(value)
  const [, owner, repo] = match ?? []
  if (!owner || !repo || owner.includes("--")) throw new WorkspaceRepositoryValidationError()
  const name = repo.replace(/\.git$/i, "")
  if (!validRepositoryName(name)) throw new WorkspaceRepositoryValidationError()
  return `https://github.com/${owner.toLowerCase()}/${name.toLowerCase()}`
}

function repositoryFields(value: unknown, required: string[]) {
  const pinned = value !== null && typeof value === "object" && Object.hasOwn(value, "expectedBaseCommit")
  const record = fields(value, pinned ? [...required, "expectedBaseCommit"] : required)
  if (pinned && !validBaseCommit(record.expectedBaseCommit)) throw new WorkspaceRepositoryValidationError()
  return record
}

export function validBaseCommit(value: unknown): value is string {
  return typeof value === "string" && commit.test(value) && !/^0+$/.test(value)
}

function selectionFrom(record: Record<string, unknown>): WorkspaceRepositorySelection {
  const selection: WorkspaceRepositorySelection = {
    repository: repository(record.repository), baseBranch: branch(record.baseBranch), workingBranch: branch(record.workingBranch),
  }
  if (typeof record.expectedBaseCommit === "string") selection.expectedBaseCommit = record.expectedBaseCommit
  if (selection.baseBranch.toLowerCase() === selection.workingBranch.toLowerCase()) throw new WorkspaceRepositoryValidationError()
  return selection
}

export function branchReference(value: unknown): BranchReference {
  const record = value as Partial<BranchReference> | null
  if (typeof record?.bindingID !== "string" || !uuid.test(record.bindingID)) throw new WorkspaceRepositoryValidationError()
  return { bindingID: record.bindingID, workingBranch: branch(record.workingBranch) }
}

export function parseWorkspaceRepositorySelection(value: unknown): WorkspaceRepositorySelection {
  return selectionFrom(repositoryFields(value, selectionFields))
}

export function sameWorkspaceRepositorySelection(left: WorkspaceRepositorySelection, right: WorkspaceRepositorySelection): boolean {
  return left.repository === right.repository && left.baseBranch === right.baseBranch && left.workingBranch === right.workingBranch &&
    left.expectedBaseCommit === right.expectedBaseCommit
}

function validResolution(record: Record<string, unknown>): boolean {
  if (record.status === "pending") return record.baseCommit === null
  return record.status === "bound" && typeof record.baseCommit === "string" && commit.test(record.baseCommit) &&
    (record.expectedBaseCommit === undefined || record.baseCommit === record.expectedBaseCommit)
}

/** Persisted bindings and control receipts must already carry canonical identity. */
export function parseWorkspaceRepositoryBinding(value: unknown): WorkspaceRepositoryBinding {
  const record = repositoryFields(value, bindingFields)
  const selection = selectionFrom(record)
  if (record.schemaVersion !== 1 || typeof record.bindingID !== "string" || !uuid.test(record.bindingID) ||
    record.repository !== selection.repository || !validResolution(record)) {
    throw new WorkspaceRepositoryValidationError()
  }
  return { ...selection, schemaVersion: 1, bindingID: record.bindingID, status: record.status as WorkspaceRepositoryBinding["status"], baseCommit: record.baseCommit as string | null }
}

export function parseWorkspaceRepositoryReceipt(value: unknown): WorkspaceRepositoryReceipt {
  const binding = parseWorkspaceRepositoryBinding(value)
  if (binding.status !== "bound" || binding.baseCommit === null) throw new WorkspaceRepositoryValidationError()
  return { ...binding, status: "bound", baseCommit: binding.baseCommit }
}

export { branch as parseWorkspaceBranch, repository as parseWorkspaceRepositoryURL }
