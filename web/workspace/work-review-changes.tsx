import { useEffect, useRef, useState } from "react"
import { Button, Status } from "@aboiteau/ui"
import type { WorkspacePatchRevision } from "../../src/workspace-patch"
import type { WorkspaceChangedFile, WorkspaceReviewChanges } from "../../src/workspace-review-changes"
import { errorMessage, readReviewChanges } from "./work-data"

type Source = WorkspacePatchRevision & { token: string; conversation: string; bindingID: string }
type Outcome = { attempt: number; changes: WorkspaceReviewChanges } | { attempt: number; error: string }

const changeLabel: Record<WorkspaceChangedFile["status"], string> = {
  added: "Added", modified: "Modified", deleted: "Deleted", type_changed: "Type changed",
}
const fileGroups = [
  { category: "test", title: "Test files" },
  { category: "configuration", title: "Configuration files" },
  { category: "other", title: "Other files" },
] as const

function ChangeGroup({ title, files }: { title: string; files: WorkspaceChangedFile[] }) {
  if (!files.length) return null
  return <div>
    <h4>{title}</h4>
    <ul>{files.map((file) => <li key={file.path}><Status>{changeLabel[file.status]}</Status> <code>{file.path}</code></li>)}</ul>
  </div>
}

function ChangedFiles({ files, totalFiles }: WorkspaceReviewChanges) {
  if (totalFiles === 0) return <p role="status">No committed files differ from the recorded base.</p>
  return <>
    <p role="status" className="connection-note">{files.length === totalFiles
      ? `${totalFiles} committed ${totalFiles === 1 ? "file differs" : "files differ"} from the base.`
      : `Showing ${files.length} of ${totalFiles} changed files. Test and configuration paths are listed first.`}</p>
    {fileGroups.map(({ category, title }) => <ChangeGroup key={category} title={title}
      files={files.filter(file => file.category === category)} />)}
  </>
}

function ChangeList({ token, conversation, bindingID, base, commit, tree, onRetry }: Source & { onRetry(): void }) {
  const [attempt, setAttempt] = useState(0)
  const [outcome, setOutcome] = useState<Outcome | null>(null)

  /**
   * @effect Read filenames when the user opens Changed files or retries it.
   * @effect-deps token, conversation, bindingID, base, commit, tree, attempt
   * @effect-side-effects Abort the read when the section closes or its exact revision changes.
   * @effect-why-not-loader File inspection is explicit within the reviewed workspace.
   */
  useEffect(() => {
    const controller = new AbortController()
    void readReviewChanges(token, conversation, { bindingID, base, commit, tree }, controller.signal).then(
      (changes) => { if (!controller.signal.aborted) setOutcome({ attempt, changes }) },
      (error: unknown) => { if (!controller.signal.aborted) setOutcome({ attempt, error: errorMessage(error) }) },
    )
    return () => controller.abort()
  }, [token, conversation, bindingID, base, commit, tree, attempt])

  if (outcome?.attempt !== attempt) return <p className="connection-note">Reading changed files…</p>
  if ("changes" in outcome) return <ChangedFiles {...outcome.changes} />
  return <div className="work-actions">
    <p role="alert" className="field-error">{outcome.error}</p>
    <Button size="sm" variant="outline" onPress={() => { onRetry(); setAttempt(count => count + 1) }}>Retry changed files</Button>
  </div>
}

export function WorkReviewChanges(source: Source) {
  const [open, setOpen] = useState(false)
  const summary = useRef<HTMLElement>(null)
  return <details className="review-changes" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary ref={summary}>Changed files</summary>
    {open && <ChangeList {...source} onRetry={() => summary.current?.focus()} />}
  </details>
}
