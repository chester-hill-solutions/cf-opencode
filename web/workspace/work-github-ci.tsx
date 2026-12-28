import { useId, useLayoutEffect, useReducer, useRef } from "react"
import { Button, Status } from "@aboiteau/ui"
import type { WorkspaceGitHubCIObservation, WorkspaceGitHubCIReview, WorkspaceGitHubCIRun } from "../../src/workspace-github-ci"
import { workspaceGitHubCIRunURL } from "../shared/contracts/workspace-github-ci"
import type { WorkspacePatchRevision } from "../../src/workspace-patch"
import type { WorkspaceReview } from "../../src/workspace-review"
import { ApiError } from "../shared/api"
import { dateTime, errorMessage, refreshReviewGitHubCI } from "./work-data"

type Revision = WorkspacePatchRevision & { bindingID: string }
type ObservedHead = NonNullable<WorkspaceReview["head"]>
type Observation = WorkspaceGitHubCIObservation
type Run = WorkspaceGitHubCIRun

const runStatus: Record<Run["status"], string> = {
  queued: "Queued", in_progress: "In progress", completed: "Completed", requested: "Requested",
  waiting: "Waiting", pending: "Pending",
}
const runConclusion: Record<NonNullable<Run["conclusion"]>, string> = {
  success: "Passed", failure: "Failed", cancelled: "Cancelled", timed_out: "Timed out",
  action_required: "Action required", neutral: "Neutral", skipped: "Skipped", stale: "Stale", startup_failure: "Startup failed",
}

function isExact(observation: Observation, revision: Pick<ObservedHead, "commit" | "tree">) {
  return observation.commit === revision.commit && observation.tree === revision.tree
}

function supportsRefresh(revision: Revision) {
  return [revision.base, revision.commit, revision.tree].every(oid => /^[a-f0-9]{40}$/.test(oid))
}

const refreshErrors: Record<number, string> = {
  403: "You do not have access to refresh GitHub Actions for this workspace.",
  409: "The observed revision changed. Refresh review and try again.",
  429: "GitHub Actions refresh is busy or rate limited. Try again later.",
  503: "Couldn’t read GitHub Actions evidence. Try again.",
}

type RefreshStatus = { state: "reading" | "complete" } | { state: "error"; message: string }
type RefreshState = { result?: WorkspaceGitHubCIReview; status?: RefreshStatus }
type RefreshEvent = { type: "started" } | { type: "completed"; result: WorkspaceGitHubCIReview } | { type: "failed"; message: string }

function reduceRefresh(state: RefreshState, event: RefreshEvent): RefreshState {
  switch (event.type) {
    case "started": return { ...state, status: { state: "reading" } }
    case "completed": return { result: event.result, status: { state: "complete" } }
    case "failed": return { ...state, status: { state: "error", message: event.message } }
  }
}

function useGitHubCIRefresh({ token, conversation, selection }: { token: string; conversation: string; selection: Revision | null }) {
  const [state, dispatch] = useReducer(reduceRefresh, {})
  const request = useRef<AbortController | null>(null)

  /**
   * @effect Abandon a refresh when the exact Review scope is removed.
   * @effect-deps none
   * @effect-side-effects Cancel the in-flight GitHub Actions request before the next scope is committed.
   * @effect-why-not-loader GitHub refresh is an explicit Work action.
   */
  useLayoutEffect(() => () => request.current?.abort(), [])

  async function refresh() {
    if (!selection || request.current) return
    const controller = new AbortController()
    request.current = controller
    dispatch({ type: "started" })
    try {
      const result = await refreshReviewGitHubCI(token, conversation, selection, controller.signal)
      if (!controller.signal.aborted) dispatch({ type: "completed", result })
    } catch (cause) {
      if (!controller.signal.aborted) {
        const message = cause instanceof ApiError ? refreshErrors[cause.status] ?? errorMessage(cause) : errorMessage(cause)
        dispatch({ type: "failed", message })
      }
    } finally {
      request.current = null
    }
  }

  return { refresh, ...state }
}

function trustedRunLink(repository: string, run: Run) {
  if (!/^https:\/\/github\.com\/[a-z0-9-]+\/[a-z0-9_.-]+$/.test(repository) ||
    ![run.runID, run.attempt].every(value => Number.isSafeInteger(value) && value > 0)) return null
  const href = workspaceGitHubCIRunURL(repository, run)
  return run.url === href ? href : null
}

function GitHubRun({ run, repository, current }: { run: Run; repository: string; current: boolean }) {
  const conclusion = run.status === "completed" ? run.conclusion : null
  const label = conclusion ? runConclusion[conclusion] : runStatus[run.status]
  const tone = current && conclusion === "success" ? "success" : current && conclusion === "failure" ? "error" : "neutral"
  const href = trustedRunLink(repository, run)
  return <li><div className="review-check">
    <div className="work-actions">
      <p className="min-w-0">{href
        ? <a className="text-primary underline underline-offset-2" href={href}
          aria-label={`${run.name} · run ${run.runID}, attempt ${run.attempt} on GitHub`}>{run.name}</a>
        : run.name}</p>
      <Status tone={tone}>{label}</Status>
    </div>
    <p className="connection-note">{run.attempt > 1 && `Attempt ${run.attempt} · `}Updated {dateTime(run.updatedAt)}</p>
  </div></li>
}

function GitHubObservation({ observation, repository, current }: { observation: Observation; repository: string; current: boolean }) {
  return <>
    <p className="connection-note">Read from GitHub {dateTime(observation.observedAt)}</p>
    {observation.runs.length
      ? <ul className="list-disc pl-5">{observation.runs.map(run => <GitHubRun key={run.runID} run={run} repository={repository} current={current} />)}</ul>
      : <p className="connection-note">No GitHub Actions push runs found. This commit is unverified by GitHub Actions.</p>}
    {observation.truncated && <p className="connection-note">More runs may exist for this commit.</p>}
  </>
}

function GitHubHistory({ observations, repository, head }: { observations: readonly Observation[]; repository: string; head: boolean }) {
  if (!observations.length) return null
  return <details className="review-changes">
    <summary>{head ? "Previous commits" : "Retained commits"}</summary>
    {observations.map(observation => <div key={`${observation.commit}:${observation.tree}`}>
      <dl className="review-facts"><div><dt>Recorded commit</dt><dd><code>{observation.commit}</code></dd></div></dl>
      <GitHubObservation observation={observation} repository={repository} current={false} />
    </div>)}
  </details>
}

function GitHubRefreshFeedback({ status }: { status?: RefreshStatus }) {
  const error = status?.state === "error"
  const message = error ? status.message : status?.state === "complete" ? "GitHub Actions evidence updated." : ""
  return <p role="status" aria-atomic="true" className={message ? error ? "field-error" : "connection-note" : "sr-only"}>{message}</p>
}

function CurrentGitHubEvidence({ head, observation, repository, unavailable }: {
  head: ObservedHead | null; observation?: Observation; repository: string; unavailable?: boolean
}) {
  if (!head) return <p className="connection-note">Observed head unavailable. GitHub Actions evidence for this checkout is unverified.</p>
  if (observation) return <GitHubObservation observation={observation} repository={repository} current />
  return !unavailable && <p className="connection-note">GitHub Actions evidence is unverified for this commit.</p>
}

function displayedObservations({ current: status, observations }: WorkspaceGitHubCIReview, head: ObservedHead | null) {
  const matching = head ? observations.find(observation => isExact(observation, head)) : undefined
  const current = matching && (status === "observed" || !matching.runs.length) ? matching : undefined
  const previous = observations.filter(observation => observation !== matching && observation.runs.length > 0)
  return { current, previous }
}

export function WorkGitHubCI({ token, conversation, repository, head, selection, retained }: {
  token: string; conversation: string; repository: string; head: ObservedHead | null; selection: Revision | null; retained: WorkspaceGitHubCIReview
}) {
  const heading = useId()
  const eligible = selection && supportsRefresh(selection) ? selection : null
  const { refresh, result, status } = useGitHubCIRefresh({ token, conversation, selection: eligible })
  const evidence = result ?? retained
  const { current, previous } = displayedObservations(evidence, head)
  const unavailable = evidence.unavailable
  const reading = status?.state === "reading"
  return <section className="review-check-group" aria-labelledby={heading}>
    <h3 id={heading}>GitHub Actions</h3>
    {head && <>
      <p className="connection-note">GitHub reports push runs for this commit. Workspace checks and task acceptance have separate evidence.</p>
      <dl className="review-facts"><div><dt>Reviewed commit</dt><dd><code>{head.commit}</code></dd></div></dl>
    </>}
    {eligible && <div className="work-actions mt-3">
      <Button size="sm" variant="outline" isPending={reading} onPress={refresh}>
        {reading ? "Reading GitHub Actions…" : "Refresh GitHub Actions"}
      </Button>
    </div>}
    <GitHubRefreshFeedback status={status} />
    {unavailable && <p className="connection-note">Retained GitHub Actions evidence is unavailable.</p>}
    <CurrentGitHubEvidence head={head} observation={current} repository={repository} unavailable={unavailable} />
    <GitHubHistory observations={previous} repository={repository} head={Boolean(head)} />
  </section>
}
