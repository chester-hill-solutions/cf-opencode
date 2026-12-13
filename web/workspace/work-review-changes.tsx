import { useEffect, useId, useState } from "react"
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger, Button, CodeBlock, Status } from "@aboiteau/ui"
import type { WorkspacePatchRevision } from "../../src/workspace-patch"
import type { WorkspaceChangedFile, WorkspaceReviewChanges } from "../../src/workspace-review-changes"
import { ApiError } from "../shared/api"
import { patchPreview } from "./patch-preview"
import { errorMessage, readPatch, readReviewChanges } from "./work-data"

type Source = WorkspacePatchRevision & { token: string; conversation: string; bindingID: string; repository: string }
type Preview = Awaited<ReturnType<typeof patchPreview>>
type Inspection = "changed files" | "committed diff"
type Outcome = { attempt: number } & (
  { changes: WorkspaceReviewChanges } | { preview: Preview } | { error: string; retry: boolean }
)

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

const previewNotes = {
  empty: "No committed changes in this diff.",
  binary: "This patch includes binary changes. Download the patch to inspect the complete change locally.",
  unsafe: "This patch contains non-UTF-8 text or hidden control characters. Download the patch to inspect the original bytes.",
  large: "This patch is too large to preview in full. Use Download patch to inspect it locally.",
  invalid: "The patch is incomplete or does not match this revision. Refresh review before trying again.",
}

function Diff({ preview, base, commit }: WorkspacePatchRevision & { preview: Preview }) {
  if (preview.kind !== "text") return <p role="status" className="connection-note">{previewNotes[preview.kind]}</p>
  return <>
    <p role="status" className="connection-note">
      Base <code>{base.slice(0, 12)}</code> → head <code>{commit.slice(0, 12)}</code>. Uncommitted edits are excluded.
    </p>
    <CodeBlock variant="diff" title="Git diff" code={preview.code} />
  </>
}

function failed(cause: unknown) {
  if (cause instanceof ApiError) {
    if (cause.status === 409) return { error: "The revision changed. Refresh review to inspect the current commit.", retry: false }
    if (cause.status === 403) return { error: "Access denied. Check the active agent and workspace.", retry: false }
    if (cause.status === 401 || cause.status === 413) return { error: errorMessage(cause), retry: false }
  }
  return { error: errorMessage(cause), retry: true }
}

async function inspect(source: Source, kind: Inspection, signal: AbortSignal) {
  const { token, conversation, bindingID, base, commit, tree, repository } = source
  const revision = { bindingID, base, commit, tree }
  if (kind === "changed files") return { changes: await readReviewChanges(token, conversation, revision, signal) }
  const file = await readPatch(token, conversation, revision, signal)
  return { preview: await patchPreview(file, repository, revision) }
}

function InspectionBody({ source, kind, onRetry }: { source: Source; kind: Inspection; onRetry(): void }) {
  const [attempt, setAttempt] = useState(0)
  const [outcome, setOutcome] = useState<Outcome | null>(null)
  const { token, conversation, bindingID, base, commit, tree, repository } = source

  /**
   * @effect Read only the requested evidence when its disclosure opens or the user retries.
   * @effect-deps token, conversation, bindingID, base, commit, tree, repository, kind, attempt
   * @effect-side-effects Abort the read when the section closes or its exact revision changes.
   * @effect-why-not-loader Inspection is explicit within the reviewed workspace.
   */
  useEffect(() => {
    const controller = new AbortController()
    const selected = { token, conversation, bindingID, base, commit, tree, repository }
    void inspect(selected, kind, controller.signal).then(
      (result) => { if (!controller.signal.aborted) setOutcome({ attempt, ...result }) },
      (cause: unknown) => { if (!controller.signal.aborted) setOutcome({ attempt, ...failed(cause) }) },
    )
    return () => controller.abort()
  }, [token, conversation, bindingID, base, commit, tree, repository, kind, attempt])

  if (outcome?.attempt !== attempt) return <p role="status" className="connection-note">Reading {kind}…</p>
  if ("changes" in outcome) return <ChangedFiles {...outcome.changes} />
  if ("preview" in outcome) return <Diff {...source} preview={outcome.preview} />
  return <div className="work-actions">
    <p role="alert" className="field-error">{outcome.error}</p>
    {outcome.retry && <Button size="sm" variant="outline" onPress={() => { onRetry(); setAttempt(count => count + 1) }}>Retry {kind}</Button>}
  </div>
}

function InspectionItem({ source, kind }: { source: Source; kind: Inspection }) {
  const id = useId()
  return <AccordionItem id={kind}>
    {({ isExpanded }) => <>
      <AccordionTrigger id={id}>{kind === "changed files" ? "Changed files" : "Committed diff"}</AccordionTrigger>
      <AccordionContent>
        {isExpanded && <InspectionBody source={source} kind={kind} onRetry={() => document.getElementById(id)?.focus()} />}
      </AccordionContent>
    </>}
  </AccordionItem>
}

export function WorkReviewChanges(source: Source) {
  return <Accordion className="review-inspection" allowsMultipleExpanded>
    <InspectionItem source={source} kind="changed files" />
    <InspectionItem source={source} kind="committed diff" />
  </Accordion>
}
