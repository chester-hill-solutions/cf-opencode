import { useCallback, useEffect, useId, useRef, useState } from "react"
import { Button, Field, FieldLabel, Input, LinkButton, Status } from "@aboiteau/ui"
import type { PublicationReceipt } from "../../src/workspace-publication-contract"
import type { ReviewEvidenceSummary } from "../../src/workspace-review-evidence"
import { reviewEvidenceFailureGuidance } from "../shared/contracts/workspace-review-evidence"
import type { WorkspaceRevisionSelection } from "../../src/workspace-revision"
import type { WorkspaceReview } from "../../src/workspace-review"
import { activeAgent } from "../shared/agent-scope"
import { useSession } from "../shared/session"
import { hasWorkspacePermission } from "../../src/workspace-permissions"
import { errorMessage } from "./work-data"
import {
  alreadyPublished, definitivePublicationRefusal, publishWork, readPublicationAttempt, readPublicationStatus, replacePublicationAttempt, resolveRejectedDraft,
  retryPublicationEvidence, reviewedPublicationSelection, type PublicationAttempt,
} from "./work-publication-data"

interface PublicationSource {
  token: string
  conversation: string
  scope: string | null
}

type Observation = Awaited<ReturnType<typeof readPublicationStatus>>
type PublishMode = "new" | "local" | "server" | "resolve" | "evidence"
const unavailable: Observation = { blockReason: null, selection: null, pending: null, publication: null, evidence: null }

function savedPublication({ scope, conversation }: PublicationSource) {
  try { return { attempt: readPublicationAttempt(scope, conversation), error: "" } }
  catch { return { attempt: null, error: "This tab could not read saved publication requests." } }
}

function usePublicationStatus(token: string, conversation: string, version: number, onReceipt: (receipt: PublicationReceipt) => void) {
  const [read, setRead] = useState<{ version: number; refresh: number; value: Observation | null; error: string }>()
  const [refresh, setRefresh] = useState(0)

  /**
   * @effect Read publication eligibility and retained receipts without starting the workspace.
   * @effect-deps token, conversation, version, refresh, onReceipt
   * @effect-side-effects Cancel the status read when Review closes or refreshes.
   * @effect-why-not-loader Publication status is read from the open conversation's Review disclosure.
   */
  useEffect(() => {
    const controller = new AbortController()
    void readPublicationStatus(token, conversation, controller.signal).then(
      (value) => {
        if (controller.signal.aborted) return
        if (value.publication) onReceipt(value.publication)
        setRead({ version, refresh, value, error: "" })
      },
      (cause: unknown) => { if (!controller.signal.aborted) setRead({ version, refresh, value: null, error: errorMessage(cause) }) },
    )
    return () => controller.abort()
  }, [token, conversation, version, refresh, onReceipt])

  return {
    observation: read?.version === version && read.refresh === refresh ? read : undefined,
    update: (apply: (value: Observation) => Observation) => setRead((current) => ({
      version, refresh, value: apply(current?.value ?? unavailable), error: "",
    })),
    reread: () => setRefresh((current) => current + 1),
  }
}

function evidenceStatusText(evidence: ReviewEvidenceSummary): string {
  if (evidence.state === "failed") {
    const guidance = evidence.reason ? " " + reviewEvidenceFailureGuidance(evidence.reason) : ""
    return "Review evidence not delivered." + guidance
  }
  if (evidence.state === "disabled") return "Review evidence comments are off for this agent's GitHub connection."
  return "Review evidence pending."
}

function EvidenceResult({ evidence, retry }: {
  evidence: Observation["evidence"]
  retry?: { pending: boolean; disabled: boolean; onRetry(): void }
}) {
  if (!evidence) return null
  if (evidence.state === "delivered" && evidence.commentURL) {
    return <LinkButton size="sm" variant="outline" href={evidence.commentURL}>Review evidence</LinkButton>
  }
  if (evidence.state === "delivered") return <Status>Review evidence recorded.</Status>
  if (!retry || (evidence.state !== "failed" && evidence.state !== "pending")) {
    return <Status>{evidenceStatusText(evidence)}</Status>
  }
  return <>
    <Status>{evidenceStatusText(evidence)}</Status>
    <Button size="sm" variant="outline" isDisabled={retry.disabled} pending={retry.pending}
      pendingLabel="Retrying evidence…" onPress={retry.onRetry}>Retry evidence</Button>
  </>
}

export function PublicationResult({ publication, evidence, retry }: {
  publication: PublicationReceipt; evidence: Observation["evidence"]
  retry?: { pending: boolean; disabled: boolean; onRetry(): void }
}) {
  const label = publication.pullRequest.draft ? "Draft pull request" : "Pull request"
  return (
    <div className="work-summary-status" role="status">
      <p>Recorded publication for commit <code>{publication.commit}</code>.</p>
      <LinkButton size="sm" variant="outline" href={publication.pullRequest.url}>
        {label} #{publication.pullRequest.number}
      </LinkButton>
      <EvidenceResult evidence={evidence} retry={retry} />
    </div>
  )
}

function useSavedPublication(source: PublicationSource) {
  const { scope, conversation } = source
  const [saved, setSaved] = useState(() => savedPublication(source))
  const stored = useRef(saved.attempt)

  const save = useCallback((next: PublicationAttempt | null) => {
    replacePublicationAttempt(scope, conversation, stored.current?.requestID, next)
    stored.current = next
    setSaved({ attempt: next, error: "" })
  }, [scope, conversation])

  const finish = useCallback((identity: Pick<PublicationReceipt, "requestID" | "commit">) => {
    if (!stored.current || !attemptMatches(stored.current, identity)) return false
    save(null)
    return true
  }, [save])
  return { saved, save, finish }
}

function usePublish(source: PublicationSource, version: number) {
  const { token, conversation } = source
  const { saved, save, finish } = useSavedPublication(source)
  const [pending, setPending] = useState<PublishMode | null>(null)
  const [error, setError] = useState("")
  const [resolution, setResolution] = useState("")
  const sending = useRef(false)

  const finishLocal = useCallback((identity: Pick<PublicationReceipt, "requestID" | "commit">) => {
    try { if (finish(identity)) setError("") }
    catch (cause) { setError(errorMessage(cause)) }
  }, [finish])
  const { observation, update, reread } = usePublicationStatus(token, conversation, version, finishLocal)

  async function execute(attempt: PublicationAttempt, mode: PublishMode) {
    if (sending.current) return
    sending.current = true
    setPending(mode)
    setError("")
    setResolution("")
    try {
      if (mode === "new") save(attempt)
      await send(attempt, mode)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      sending.current = false
      setPending(null)
    }
  }

  async function send(attempt: PublicationAttempt, mode: PublishMode) {
    try {
      const result = mode === "resolve" ? await resolveRejectedDraft(token, conversation, attempt)
        : await publishWork(token, conversation, attempt, mode === "server")
      if (typeof result.resolved === "string") {
        update((current) => ({ ...current, selection: null, pending: null }))
        finishLocal({ requestID: attempt.requestID, commit: attempt.revision.commit })
        setResolution(result.resolved)
        return
      }
      const { publication, evidence } = result
      update((current) => ({ ...current, selection: null, pending: null, publication, evidence }))
      finishLocal(publication)
    } catch (cause) {
      if (definitivePublicationRefusal(cause)) {
        update((current) => ({ ...current, pending: null, selection: null }))
        finishLocal({ requestID: attempt.requestID, commit: attempt.revision.commit })
      } else {
        reread()
      }
      throw cause
    }
  }

  async function retryEvidence(publication: PublicationReceipt, evidence: ReviewEvidenceSummary) {
    if (sending.current) return
    sending.current = true
    setPending("evidence")
    setError("")
    setResolution("")
    try {
      const result = await retryPublicationEvidence(token, conversation, publication, evidence)
      update((current) => ({ ...current, publication: result.publication, evidence: result.evidence }))
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      sending.current = false
      setPending(null)
    }
  }

  return { observation, saved, pending, error, resolution, execute, retryEvidence }
}

function SlackPublishCommand({ selection }: { selection: WorkspaceRevisionSelection }) {
  const id = useId()
  const { bindingID, base, commit, tree, remoteHead } = selection
  const command = `!publish ${bindingID} ${base} ${commit} ${tree} ${remoteHead ?? "none"}`
  return (
    <Field>
      <FieldLabel htmlFor={id}>Slack publish command</FieldLabel>
      <Input id={id} value={command} readOnly onFocus={event => event.currentTarget.select()} />
    </Field>
  )
}

function PublishSelection({ review, selection, slackConnected }: {
  review: WorkspaceReview; selection: WorkspaceRevisionSelection; slackConnected: boolean
}) {
  return (
    <div className="work-summary-status">
      <dl className="review-facts">
        <div><dt>GitHub working branch head</dt><dd>{selection.remoteHead ? <code>{selection.remoteHead}</code> : "New branch"}</dd></div>
      </dl>
      <p>Draft pull request from <code>{review.repository?.workingBranch}</code> into <code>{review.repository?.baseBranch}</code>.</p>
      {slackConnected && <SlackPublishCommand selection={selection} />}
    </div>
  )
}

function attemptMatches(attempt: PublicationAttempt, receipt: Pick<PublicationReceipt, "requestID" | "commit">) {
  return receipt.requestID === attempt.requestID && receipt.commit === attempt.revision.commit
}

function recoveryAttempt(status: Observation, saved: PublicationAttempt | null) {
  if (status.pending) return { attempt: status.pending, mode: "server" as const }
  if (!saved || (status.publication && attemptMatches(saved, status.publication))) return null
  return { attempt: saved, mode: "local" as const }
}

function publicationAction(review: WorkspaceReview, current: Observation, saved: PublicationAttempt | null) {
  if (current.pending?.draftRejection) return { kind: "resolve" as const, attempt: current.pending }
  const recovery = recoveryAttempt(current, saved)
  if (recovery) return { kind: "retry" as const, ...recovery }
  const selection = reviewedPublicationSelection(review, current.selection)
  if (!selection || alreadyPublished(review, selection, current.publication)) return null
  return { kind: "publish" as const, selection }
}

function PublicationControls({ review, current, state, slackConnected, onFinished }: {
  review: WorkspaceReview; current: Observation; state: ReturnType<typeof usePublish>; slackConnected: boolean;
  onFinished(): void
}) {
  const { observation, saved, pending, execute } = state
  const action = publicationAction(review, current, saved.attempt)
  if (!action) return null
  const retry = action.kind === "retry"
  const disabled = publicationActionDisabled(action.kind, observation?.value, current.blockReason, saved.error)
  if (action.kind === "resolve") return <RejectedDraftControl attempt={action.attempt} disabled={disabled}
    pending={pending !== null} onResolve={async () => { await execute(action.attempt, "resolve"); onFinished() }} />

  const confirm = async () => {
    if (disabled) return
    await (action.kind === "retry" ? execute(action.attempt, action.mode)
      : execute({ requestID: crypto.randomUUID(), revision: action.selection }, "new"))
    onFinished()
  }

  return (
    <div className="work-summary-status">
      {retry ? <p>Publication needs confirmation for commit <code>{action.attempt.revision.commit}</code>.</p>
        : <PublishSelection review={review} selection={action.selection} slackConnected={slackConnected && !current.blockReason} />}
      <Button variant="outline" isDisabled={disabled} pending={pending !== null}
        pendingLabel={pending === "new" ? "Publishing…" : "Checking publication…"} onPress={() => void confirm()}>
        {retry ? "Retry publication" : "Publish draft pull request"}
      </Button>
    </div>
  )
}

function publicationActionDisabled(kind: "publish" | "retry" | "resolve", observation: Observation | null | undefined, blockReason: string | null, savedError: string) {
  return !observation || Boolean(blockReason) || (kind === "publish" && Boolean(savedError))
}

function RejectedDraftControl({ attempt, disabled, pending, onResolve }: {
  attempt: PublicationAttempt; disabled: boolean; pending: boolean; onResolve(): Promise<void>;
}) {
  return (
    <div className="work-summary-status">
      <p>The branch was pushed to GitHub at commit <code>{attempt.revision.commit}</code>. GitHub refused the draft pull request.</p>
      <p>End this attempt to review a new publication. The pushed branch will stay on GitHub.</p>
      <Button variant="outline" isDisabled={disabled} pending={pending} pendingLabel="Checking GitHub…" onPress={() => void onResolve()}>
        End failed publication attempt
      </Button>
    </div>
  )
}

function publicationError({ observation, saved, error }: ReturnType<typeof usePublish>) {
  return observation?.error || saved.error || (observation?.value?.blockReason ? null : error)
}

function GithubAccessLink({ missing }: { missing?: boolean }) {
  const session = useSession()
  if (!missing || session.status !== "signed-in" || !hasWorkspacePermission(activeAgent(session.session)?.role, "github.inspect")) return null
  return <> <a href="/settings/#github" target="_blank" rel="noopener noreferrer">Check GitHub access in Settings</a> (opens a new tab).</>
}

function PublicationFeedback({ review, state }: { review: WorkspaceReview; state: ReturnType<typeof usePublish> }) {
  const { observation, saved } = state
  const current = observation?.value
  const message = publicationError(state)
  if (message) return <p role="alert" className="field-error">{message}</p>
  if (state.resolution) return <p role="status" className="connection-note">{state.resolution}</p>
  if (!observation) return <p role="status" className="connection-note">Reading publication status…</p>
  if (current?.blockReason) return (
    <p role="status" className="connection-note">
      {current.blockReason}<GithubAccessLink missing={current.missingGithub} />{review.head && " You can still use Download patch to share these changes."}
    </p>
  )
  if (needsReviewRefresh(review, current, saved.attempt)) {
    return <p className="connection-note">Refresh Review when the current checkout and GitHub branch can be verified.</p>
  }
  return null
}

function needsReviewRefresh(review: WorkspaceReview, current: Observation | null | undefined, attempt: PublicationAttempt | null) {
  return current && !recoveryAttempt(current, attempt) && !reviewedPublicationSelection(review, current.selection)
}

export function WorkPublication({ review, version, slackConnected, ...source }: PublicationSource & {
  review: WorkspaceReview; version: number; slackConnected: boolean
}) {
  const state = usePublish(source, version)
  const heading = useRef<HTMLHeadingElement>(null)
  const current = state.observation?.value ?? unavailable
  return (
    <div className="review-sync work-publication">
      <h3 ref={heading} tabIndex={-1}>Publication</h3>
      {current.publication && <PublicationResult publication={current.publication} evidence={current.evidence}
        retry={{ pending: state.pending === "evidence", disabled: !state.observation || Boolean(current.blockReason),
          onRetry: () => { if (current.publication && current.evidence) void state.retryEvidence(current.publication, current.evidence) } }} />}
      <PublicationControls review={review} current={current} state={state} slackConnected={slackConnected} onFinished={() => heading.current?.focus()} />
      <PublicationFeedback review={review} state={state} />
    </div>
  )
}
