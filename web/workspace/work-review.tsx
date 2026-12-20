import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { Button, FieldError, Status } from "@aboiteau/ui"
import { WORKSPACE_REVIEW_RESTORE_PATH, type WorkspaceReview, type WorkspaceReviewCheck } from "../../src/workspace-review"
import { api } from "../shared/api"
import { conversationPath, dateTime, errorMessage, readPatch, readReview } from "./work-data"
import { savePatch } from "./save-patch"
import type { WorkOrderReviewSource } from "./work-order-review"
import { WorkReviewChanges } from "./work-review-changes"
import { WorkReviewHeader } from "./work-review-header"
import { WorkRequestCheck } from "./work-request-check"
import { WorkGitHubCI } from "./work-github-ci"
import { WorkPublication } from "./work-publication"
import { WorkSetupEvidence } from "./work-setup-evidence"
import { WorkSync } from "./work-sync"
import { reviewCheckGroups } from "./work-review-outcomes"

type ReviewSource = WorkOrderReviewSource & { scope: string | null; slackConnected: boolean }
type CheckResult = NonNullable<WorkspaceReviewCheck["result"]>

const outcomeLabel: Record<CheckResult["outcome"], string> = {
  passed: "Passed", failed: "Failed", timeout: "Timed out", cancelled: "Cancelled", oom: "Out of memory",
  collector_error: "Checker error", not_run: "Not run", cleanup_unknown: "Cleanup could not be confirmed",
}
const statusLabel: Record<WorkspaceReviewCheck["status"], string> = {
  requested: "Requested", exported: "Source exported", queued: "Queued", claimed: "Claimed by checker", completed: "Completed",
}
const cleanupLabel: Record<CheckResult["cleanup"], string> = {
  confirmed: "Cleanup confirmed", reconciled: "Cleanup reconciled after the run", unconfirmed: "Cleanup unconfirmed",
}

function ReviewRepository({ review, restoreAction }: { review: WorkspaceReview; restoreAction: ReactNode }) {
  const { repository, head } = review
  if (!repository) return <p className="connection-note">This conversation has no bound repository.</p>

  return (
    <>
      <dl className="review-facts">
        <div><dt>Repository</dt><dd>{repository.repository}</dd></div>
        <div><dt>Branches</dt><dd>{repository.baseBranch} → {repository.workingBranch}</dd></div>
        <div><dt>Base commit</dt><dd>{repository.baseCommit ? <code>{repository.baseCommit}</code> : "Binding pending"}</dd></div>
        <div>
          <dt>Observed head</dt>
          <dd>{head ? <code>{head.commit}</code> : "Unavailable"}</dd>
        </div>
        {head && <div><dt>Observed tree</dt><dd><code>{head.tree}</code></dd></div>}
      </dl>
      {head && <p className="connection-note">Head observed {dateTime(head.observedAt)}.</p>}
      {head?.commit === repository.baseCommit && <p className="connection-note">The observed head equals the base commit.</p>}
      {!head && repository.status === "bound" && (
        <p className="connection-note">Retained checks are shown by their recorded commit. Refresh when the checkout is available to compare them with the head.</p>
      )}
      {restoreAction}
    </>
  )
}

function ReviewCheck({ check }: { check: WorkspaceReviewCheck }) {
  const { result } = check
  const label = result ? outcomeLabel[result.outcome] : statusLabel[check.status]
  return (
    <li className="review-check">
      <div className="work-actions">
        <Status>{label}</Status>
        {result && result.exitCode !== null && <span>Exit code {result.exitCode}</span>}
        {result && <span>{cleanupLabel[result.cleanup]}</span>}
      </div>
      <p><code>{check.argv.join(" ")}</code></p>
      <p className="connection-note">Commit <code>{check.commit}</code></p>
      {check.tree && <p className="connection-note">Tree <code>{check.tree}</code></p>}
      {result && <p className="connection-note">Recorded by the local checker at {dateTime(result.finishedAt)}.</p>}
    </li>
  )
}

function CheckGroup({ title, checks, empty }: { title: string; checks: WorkspaceReviewCheck[]; empty: string }) {
  if (!checks.length && !empty) return null
  return (
    <div className="review-check-group">
      <h3>{title}</h3>
      {checks.length
        ? <ul>{checks.map((check) => <ReviewCheck key={check.requestID} check={check} />)}</ul>
        : <p className="connection-note">{empty}</p>}
    </div>
  )
}

function CheckComparisons({ comparisons }: { comparisons: ReturnType<typeof reviewCheckGroups>["comparisons"] }) {
  if (!comparisons.length) return null
  return (
    <div className="review-check-group">
      <h3>Base and head comparison</h3>
      <ul>
        {comparisons.map(({ base, head }) => {
          const baseLabel = base.result ? outcomeLabel[base.result.outcome].toLowerCase() : statusLabel[base.status].toLowerCase()
          const headLabel = head.result ? outcomeLabel[head.result.outcome].toLowerCase() : statusLabel[head.status].toLowerCase()
          return <li className="review-check" key={`${base.requestID}:${head.requestID}`}>
            <p><code>{base.argv.join(" ")}</code></p>
            <p>Base {baseLabel}. Observed head {headLabel}.</p>
          </li>
        })}
      </ul>
    </div>
  )
}

function ReviewResults({ review }: { review: WorkspaceReview }) {
  if (review.repository?.status !== "bound") return null
  const { baselineAndHead, baseline, observedHead, stale, unverified, comparisons } = reviewCheckGroups(review)
  const hasHead = review.head !== null
  const baseCommit = review.repository.baseCommit
  const sameRevision = Boolean(review.head && baseCommit === review.head.commit)
  return (
    <>
      <CheckComparisons comparisons={comparisons} />
      {sameRevision ? <>
        <CheckGroup title="Checks for base and observed head (same commit and tree)" checks={baselineAndHead}
          empty="No retained check matches this exact commit and tree." />
        <CheckGroup title="Other retained checks for base commit" checks={baseline} empty="" />
      </> : <>
        <CheckGroup title="Retained checks for base commit" checks={baseline}
          empty="No retained baseline result is available." />
        {hasHead && <CheckGroup title="Checks for the exact observed head commit and tree" checks={observedHead}
          empty="No retained check matches this exact commit and tree." />}
      </>}
      {!hasHead && <CheckGroup title="Observed head unavailable" checks={[]}
        empty="The current checkout could not be read. Retained check records remain shown by their recorded commit." />}
      <CheckGroup title="Checks for another commit or tree" checks={stale} empty="" />
      <CheckGroup title={hasHead ? "Checks without a verified head match" : "Other retained checks while head is unavailable"}
        checks={unverified} empty="" />
      <div className="review-check-group">
        <h3>Review coverage</h3>
        <dl className="review-facts">
          <div><dt>Working-tree edits</dt><dd>Unverified</dd></div>
          <div><dt>Baseline checks</dt><dd>{review.coverage.baselineChecks === "recorded" ? "Recorded for the retained base commit" : "No retained baseline result"}</dd></div>
          <div><dt>Test or configuration behavior</dt><dd>Not evaluated</dd></div>
          <div><dt>Acceptance criteria verification</dt><dd>Requires reviewer assessment</dd></div>
        </dl>
      </div>
    </>
  )
}

function reviewSelection({ repository, head }: WorkspaceReview) {
  if (repository?.status !== "bound" || !repository.baseCommit || !head) return null
  return { bindingID: repository.bindingID, base: repository.baseCommit, commit: head.commit, tree: head.tree }
}

function ReviewDetails({ review, token, conversation, scope, version, slackConnected, onSync, restoreAction }: Omit<ReviewSource, "turns" | "selectedTurnID"> & {
  review: WorkspaceReview | null; version: number; onSync(): void; restoreAction: ReactNode
}) {
  if (!review) return null
  const repository = review.repository
  const bound = repository?.status === "bound"
  const changes = reviewSelection(review)
  return <>
    {bound && <WorkSync key={repository.bindingID} token={token} conversation={conversation}
      warm={Boolean(review.head)} onSync={onSync} />}
    <ReviewRepository review={review} restoreAction={restoreAction} />
    {bound && <>
      <WorkRequestCheck key={JSON.stringify([scope, conversation, changes])} token={token} conversation={conversation}
        selection={changes} onRequested={onSync} />
      {changes && <WorkReviewChanges key={JSON.stringify([scope, conversation, repository.repository, changes])}
        token={token} conversation={conversation} repository={repository.repository} {...changes} />}
      <WorkSetupEvidence receipts={review.offlineSetup} unavailable={review.offlineSetupUnavailable}
        projectReceipts={review.projectSetup} projectUnavailable={review.projectSetupUnavailable} />
    </>}
    <ReviewResults review={review} />
    {bound && <>
      {review.githubCI && <WorkGitHubCI key={JSON.stringify([changes ?? repository.bindingID, version, scope])}
        token={token} conversation={conversation} repository={repository.repository} head={review.head} selection={changes}
        retained={review.githubCI} />}
      <WorkPublication key={`${repository.bindingID}:${scope ?? ""}`} token={token} conversation={conversation}
        scope={scope} review={review} version={version} slackConnected={slackConnected} />
    </>}
  </>
}

function useReviewRestore({ token, conversation, review, onRestored }: Pick<ReviewSource, "token" | "conversation"> & {
  review: WorkspaceReview | null
  onRestored(review: WorkspaceReview): void
}) {
  const [error, setError] = useState("")
  const [restoring, setRestoring] = useState(false)
  const [restores, setRestores] = useState(0)
  const request = useRef<AbortController | null>(null)

  /**
   * @effect Abort the restore request when this conversation's Review closes.
   * @effect-deps none
   * @effect-side-effects Cancel the in-flight restore transport on unmount.
   * @effect-why-not-loader A restore is an explicit user action.
   */
  useEffect(() => () => request.current?.abort(), [])

  const bindingID = review?.repository?.bindingID
  const available = review?.restore === "available"
  async function restore() {
    if (!available || !bindingID || request.current) return
    const controller = new AbortController()
    request.current = controller
    setRestoring(true)
    setError("")
    try {
      const result = await api<WorkspaceReview>(token, `${conversationPath(conversation)}${WORKSPACE_REVIEW_RESTORE_PATH}`, {
        body: { bindingID },
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(180_000)]),
      })
      if (!controller.signal.aborted) {
        onRestored(result)
        setRestores((current) => current + 1)
      }
    } catch (cause) {
      if (!controller.signal.aborted) setError(errorMessage(cause))
    } finally {
      request.current = null
      if (!controller.signal.aborted) setRestoring(false)
    }
  }
  return { error, restoring, restores, restore, available }
}

function ReviewRestoreAction({ review, state }: { review: WorkspaceReview | null; state: ReturnType<typeof useReviewRestore> }) {
  if (review?.restore === "no_checkpoint") return <p className="connection-note">There is no saved checkpoint for this workspace.</p>
  const restored = state.restores > 0 && Boolean(review?.head)
  if (!state.available && !restored) return null
  return (
    <>
      <div className="work-actions">
        <Button size="sm" variant="outline" aria-disabled={restored} isPending={state.restoring} onPress={() => void state.restore()}>
          {state.restoring ? "Restoring workspace…" : restored ? "Workspace restored" : "Restore workspace"}
        </Button>
        <span role="status">{restored ? "Current commit and tree verified." : ""}</span>
      </div>
      <FieldError className="field-error">{state.error}</FieldError>
    </>
  )
}

function ReviewBody({ token, conversation, scope, slackConnected, turns, selectedTurnID }: ReviewSource) {
  const [review, setReview] = useState<WorkspaceReview | null>(null)
  const [error, setError] = useState("")
  const [revision, setRevision] = useState(0)
  const [downloading, setDownloading] = useState(false)
  const downloadRequest = useRef<AbortController | null>(null)
  const reviewSyncedHead = useCallback(() => setRevision((current) => current + 1), [])
  const restore = useReviewRestore({ token, conversation, review, onRestored: setReview })

  /**
   * @effect Read the review after the user opens or refreshes it.
   * @effect-deps token, conversation, revision
   * @effect-side-effects Abort review and patch requests when the disclosure closes or its inputs change.
   * @effect-why-not-loader The check and head read is user-triggered within the current conversation.
   */
  useEffect(() => {
    const controller = new AbortController()
    void readReview(token, conversation, controller.signal).then(
      (result) => { if (!controller.signal.aborted) setReview(result) },
      (cause: unknown) => { if (!controller.signal.aborted) setError(errorMessage(cause)) },
    )
    return () => { controller.abort(); downloadRequest.current?.abort() }
  }, [token, conversation, revision])

  const awaitingCollector = Boolean(review?.checks.some(check => check.status !== "completed"))

  /**
   * @effect Poll retained check status while a browser-requested check is outstanding.
   * @effect-deps token, conversation, awaitingCollector, review
   * @effect-side-effects Cancel the pending poll timer when Review closes or a newer read replaces it.
   * @effect-why-not-loader Check progress changes asynchronously after an explicit request.
   */
  useEffect(() => {
    if (!awaitingCollector) return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      void readReview(token, conversation, controller.signal).then(
        (result) => { if (!controller.signal.aborted) setReview(result) },
        (cause: unknown) => { if (!controller.signal.aborted) setError(errorMessage(cause)) },
      )
    }, 5000)
    return () => { clearTimeout(timer); controller.abort() }
  }, [token, conversation, awaitingCollector, review])

  const pending = !review && !error
  function refresh() {
    if (pending || restore.restoring) return
    downloadRequest.current?.abort()
    setReview(null)
    setError("")
    setRevision((current) => current + 1)
  }

  const selection = useMemo(() => review && reviewSelection(review), [review])
  async function download() {
    if (!selection || downloadRequest.current) return
    const controller = new AbortController()
    downloadRequest.current = controller
    setDownloading(true)
    setError("")
    try {
      const patch = await readPatch(token, conversation, selection, controller.signal)
      if (!controller.signal.aborted) savePatch(patch, selection.commit)
    } catch (cause) {
      if (!controller.signal.aborted) setError(errorMessage(cause))
    } finally {
      downloadRequest.current = null
      setDownloading(false)
    }
  }

  return (
    <div className="review-body">
      <WorkReviewHeader token={token} conversation={conversation} turns={turns}
        selectedTurnID={selectedTurnID} revision={revision} selection={selection}
        error={<FieldError className="field-error">{error}</FieldError>} actions={<>
          <Button size="sm" variant="outline" isDisabled={restore.restoring} isPending={pending} onPress={refresh}>
            {pending ? "Reading review…" : "Refresh review"}
          </Button>
          {selection && <Button size="sm" variant="outline" pending={downloading} pendingLabel="Preparing patch…" onPress={download}>Download patch</Button>}
        </>} />
      <ReviewDetails review={review} token={token} conversation={conversation} scope={scope} version={revision + restore.restores}
        slackConnected={slackConnected} onSync={reviewSyncedHead} restoreAction={<ReviewRestoreAction review={review} state={restore} />} />
    </div>
  )
}

export function WorkReview(source: ReviewSource) {
  const [open, setOpen] = useState(false)
  return (
    <details className="workspace-review" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Review workspace</summary>
      {open && <ReviewBody key={source.conversation} {...source} />}
    </details>
  )
}
