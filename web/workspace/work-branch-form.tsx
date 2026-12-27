import { useId, useState, type FormEvent } from "react"
import { Button, Field, FieldDescription, FieldError, FieldLabel, Input, Status } from "@aboiteau/ui"
import type { WorkspaceRepositoryBinding, WorkspaceRepositorySelection } from "../../src/workspace-repository"
import { parseWorkspaceBranch, parseWorkspaceRepositorySelection, parseWorkspaceRepositoryURL } from "../shared/contracts/workspace-repository"

interface BranchFormProps {
  defaults: { workspaceRepo: string; workspaceBranch: string; pinnedStarts: boolean } | null
  onSave(selection: WorkspaceRepositorySelection): void
  onCancel(): void
  pending: boolean
}

type BranchField = keyof WorkspaceRepositorySelection
type Issue = { field: BranchField; message: string }

// The shared parser rejects the whole selection. Locate the first field to correct.
function firstIssue(selection: WorkspaceRepositorySelection): Issue {
  try { parseWorkspaceRepositoryURL(selection.repository) } catch {
    return { field: "repository", message: "Use a GitHub URL like https://github.com/owner/repo without credentials or query parameters." }
  }
  try { parseWorkspaceBranch(selection.baseBranch) } catch {
    return { field: "baseBranch", message: "Use a base branch such as main or release/v2." }
  }
  try { parseWorkspaceBranch(selection.workingBranch) } catch {
    return { field: "workingBranch", message: "Use a working branch such as aboiteau/fix-tests." }
  }
  if (selection.baseBranch.toLowerCase() === selection.workingBranch.toLowerCase()) {
    return { field: "workingBranch", message: "Choose a working branch different from the base branch." }
  }
  return { field: "expectedBaseCommit", message: "Enter a full 40- or 64-character commit SHA, or leave this blank." }
}

// The form mounts only after the user opens setup and preferences resolve.
function focusRepository(input: HTMLInputElement | null) {
  input?.focus()
}

export function BranchForm({ defaults, onSave, onCancel, pending }: BranchFormProps) {
  const prefix = useId()
  const [branch] = useState(() => `aboiteau/work-${crypto.randomUUID().slice(-12)}`)
  const [issue, setIssue] = useState<Issue | null>(null)

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending) return
    const data = new FormData(event.currentTarget)
    const value = (name: BranchField) => String(data.get(name) ?? "").trim()
    const pin = value("expectedBaseCommit").toLowerCase()
    const draft = {
      repository: value("repository"), baseBranch: value("baseBranch"), workingBranch: value("workingBranch"),
      ...(pin && { expectedBaseCommit: pin }),
    }
    let selection: WorkspaceRepositorySelection
    try {
      selection = parseWorkspaceRepositorySelection(draft)
    } catch {
      const invalid = firstIssue(draft)
      setIssue(invalid)
      document.getElementById(`${prefix}-${invalid.field}`)?.focus()
      return
    }
    setIssue(null)
    onSave(selection)
  }

  function field(name: BranchField, label: string, defaultValue: string, hint?: string) {
    const id = `${prefix}-${name}`
    const error = issue?.field === name ? issue.message : undefined
    const urlProps = name === "repository"
      ? { type: "url", placeholder: "https://github.com/owner/repo", ref: focusRepository }
      : { type: "text" }
    return (
      <Field>
        <FieldLabel htmlFor={id}>{label}</FieldLabel>
        <Input id={id} name={name} defaultValue={defaultValue} {...urlProps}
          spellCheck={false} autoCapitalize="none" autoComplete="off"
          required={name !== "expectedBaseCommit"} readOnly={pending}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${id}-error` : hint ? `${id}-hint` : undefined}
          onChange={() => { if (error) setIssue(null) }} />
        {hint && <FieldDescription id={`${id}-hint`}>{hint}</FieldDescription>}
        {error && <FieldError role="alert" id={`${id}-error`}>{error}</FieldError>}
      </Field>
    )
  }

  return (
    <form className="branch-form" aria-label="Branch setup" noValidate onSubmit={submit}>
      <p>Once saved, you can’t change this conversation’s branch. Your agent defaults stay the same.</p>
      {!defaults && <p role="status">Couldn’t load your defaults. Enter the repository and base branch here.</p>}
      {field("repository", "GitHub repository URL", defaults?.workspaceRepo ?? "")}
      <div className="branch-fields">
        {field("baseBranch", "Base branch", defaults?.workspaceBranch || "main")}
        {field("workingBranch", "Working branch", branch)}
      </div>
      {defaults?.pinnedStarts ? field("expectedBaseCommit", "Starting commit (optional)", "",
        "Enter a full commit SHA from the base branch, or leave blank to use its latest commit at first checkout.")
        : <p>Exact commit selection is unavailable. Checkout uses the latest commit on the base branch.</p>}
      <div className="work-actions">
        <Button type="submit" pending={pending} pendingLabel="Saving…">Save branch</Button>
        <Button type="button" variant="ghost" isDisabled={pending} onPress={onCancel}>Cancel</Button>
      </div>
    </form>
  )
}

export function BranchSummary({ binding }: { binding: WorkspaceRepositoryBinding }) {
  const checkedOut = binding.status === "bound"
  const commit = binding.baseCommit ?? binding.expectedBaseCommit
  return (
    <div className="branch-summary">
      <Status tone={checkedOut ? "success" : "neutral"}>{checkedOut ? "Checked out" : "Checkout pending"}</Status>
      <dl className="review-facts">
        <div><dt>Repository</dt><dd>{binding.repository}</dd></div>
        <div><dt>Branches</dt><dd>{binding.baseBranch} → {binding.workingBranch}</dd></div>
        <div>
          <dt>{binding.expectedBaseCommit ? "Pinned commit" : "Starting commit"}</dt>
          <dd>{commit ? <code>{commit}</code> : "Latest commit on the base branch at first checkout"}</dd>
        </div>
      </dl>
    </div>
  )
}
