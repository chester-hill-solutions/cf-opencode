import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react"
import { Button, Status } from "@aboiteau/ui"
import { ApiError } from "../shared/api"
import type { ConversationTurnList } from "../../src/conversation/turn-list"
import { workAttentionLabel, workProgressLabel } from "../shared/contracts/work-progress"
import type { CheckpointFailure, SourceCheckpointReceipt, SourceRestoreFailureRecord } from "../../src/workspace-source-checkpoint"
import { CHECKPOINT_PHASE_LABEL, CHECKPOINT_REASON_LABEL, SOURCE_RECOVERY_TERM, shortCommit, sourceCheckpointErrorLabel, sourceRestoreFailureDisplay } from "../shared/contracts/workspace-source-checkpoint"
import { dateTime, errorMessage, readCheckpointPatch, readWork } from "./work-data"
import { savePatch } from "./save-patch"
import { WorkComposer } from "./work-composer"
import { questionTurn, WorkQuestions } from "./work-questions"
import { WorkReview } from "./work-review"
import { WorkTurns, type WorkTurnSelection } from "./work-turns"
import { WorkAutomation } from "./work-automation"
import { WorkGitHubReviewPreview } from "./work-github-review-preview"
import { useBranchSetup, WorkRepositoryBinding, type BranchSource } from "./work-repository-binding"
import { WorkReadiness } from "./work-readiness"
import type { WorkSubmission } from "./work-submissions"

const phaseLabels: Record<ConversationTurnList["phase"], string> = {
  idle: "Idle",
  admitting: "Preparing",
  running: "Running",
  settling: "Settling",
  queued: "Queued",
}

function hasPendingWork(work: ConversationTurnList) {
  if (work.phase !== "idle") return true
  return work.queueDepth > 0 && !work.settlementBlocked
}

export function useWork(token: string, conversation: string, enabled = true) {
  const [snapshot, setSnapshot] = useState<{ work: ConversationTurnList; revision: number } | null>(null)
  const [error, setError] = useState("")
  const [revision, setRevision] = useState(0)
  const [denied, setDenied] = useState(false)
  const latestRevision = useRef(0)
  const polling = useRef(false)

  /**
   * @effect Refresh durable turn status while the selected conversation has active work.
   * @effect-deps token, conversation, revision, enabled
   * @effect-side-effects Abort the in-flight GET and clear the next poll on cleanup.
   * @effect-why-not-loader The selection and refresh action live in this workspace.
   */
  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    async function refresh() {
      try {
        const result = await readWork(token, conversation, controller.signal)
        if (controller.signal.aborted) return
        setDenied(false)
        setSnapshot({ work: result, revision })
        setError("")
        polling.current = hasPendingWork(result)
      } catch (cause) {
        if (controller.signal.aborted) return
        if (cause instanceof ApiError && [401, 403, 409].includes(cause.status)) {
          setDenied(true)
          setSnapshot(null)
          polling.current = false
        }
        setError(errorMessage(cause))
      }
      if (polling.current) timer = setTimeout(() => void refresh(), 5000)
    }
    void refresh()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [token, conversation, revision, enabled])

  const refresh = useCallback(() => {
    const nextRevision = ++latestRevision.current
    setRevision(nextRevision)
    return nextRevision
  }, [])

  return { snapshot, error, refresh, denied }
}

function phaseTitle(phase: ConversationTurnList["phase"]) {
  return phase === "idle" ? "Ready for a request" : phaseLabels[phase]
}

function ProgressSummary({ work }: { work: ConversationTurnList }) {
  const attention = work.attention ?? (work.settlementBlocked ? "settlement" : undefined)
  const progress = work.lastProgress && workProgressLabel[work.lastProgress.kind]
  const state = work.lastProgress?.kind
  const headline = attention ? workAttentionLabel[attention] : progress
  return (
    <div className="work-summary-status conversation-progress" role="status"
      data-state={attention ?? state}>
      <strong>{headline ?? phaseTitle(work.phase)}</strong>
      {attention && progress && <span>Last progress · {progress}</span>}
    </div>
  )
}

function WorkSummary({ work }: { work: ConversationTurnList | undefined }) {
  if (!work) return null
  const progress = work.lastProgress
  return (
    <>
      <dl className="inspection-grid">
        <div><dt>Runtime phase</dt><dd>{phaseLabels[work.phase]}</dd></div>
        {progress && progress.observedAt !== null && <div>
          <dt>Last progress recorded</dt>
          <dd><time dateTime={new Date(progress.observedAt).toISOString()}>{dateTime(progress.observedAt)}</time></dd>
        </div>}
        <div><dt>Session</dt><dd>{work.sessionID ?? "Not started"}</dd></div>
        <div><dt>Queued requests</dt><dd>{work.queueDepth}</dd></div>
        <div><dt>Pending approvals</dt><dd>{work.pendingApprovals}</dd></div>
        <div>
          <dt>Last full checkpoint</dt>
          <dd>{work.checkpointAt === null ? "Not recorded" : dateTime(work.checkpointAt)}</dd>
        </div>
      </dl>
    </>
  )
}

type RecoverySource = { token: string; conversation: string }

/** The download route's bounded codes, never the raw code, with its status. */
function downloadError(cause: unknown): string {
  if (cause instanceof ApiError && typeof cause.details === "object" && cause.details !== null && "error" in cause.details) {
    const label = sourceCheckpointErrorLabel(cause.details.error)
    if (label) return `${label} (HTTP ${cause.status})`
  }
  return errorMessage(cause)
}

function DownloadSource({ source, token, conversation }: RecoverySource & { source: SourceCheckpointReceipt }) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState("")

  async function download() {
    setPending(true)
    setError("")
    try {
      savePatch(await readCheckpointPatch(token, conversation, source), source.commit)
    } catch (cause) {
      setError(downloadError(cause))
    } finally { setPending(false) }
  }
  return (
    <div className="work-actions">
      <Button size="sm" variant="outline" pending={pending} pendingLabel="Downloading source…" onPress={download}>Download checkpoint source</Button>
      {error && <p role="alert" className="field-error">{error}</p>}
    </div>
  )
}

function checkpointFailureText(failure: CheckpointFailure) {
  return `${CHECKPOINT_PHASE_LABEL[failure.phase]} ${CHECKPOINT_REASON_LABEL[failure.reason]} · ${dateTime(failure.at)}`
}

function BaseCommit({ base }: { base: string }) {
  const [copied, setCopied] = useState(false)
  const short = shortCommit(base) ?? base.slice(0, 7)
  async function copy() {
    try {
      await navigator.clipboard.writeText(base)
      setCopied(true)
    } catch {
      // Clipboard access can be denied; the hash stays selectable.
    }
  }
  return (
    <span className="work-actions">
      <code title={base}>{short}</code>
      <Button size="xs" variant="ghost" onPress={copy}
        aria-label={copied ? "Base commit copied" : `Copy base commit ${short}`}>
        {copied ? "Copied" : "Copy"}
      </Button>
    </span>
  )
}

function RestoreFailure({ failure, download }: { failure: SourceRestoreFailureRecord | null; download: ReactNode }) {
  const display = sourceRestoreFailureDisplay(failure)
  if (!display) return <>{download}</>
  return (
    <>
      <div className="work-actions">
        <Status tone="error">{SOURCE_RECOVERY_TERM} blocked</Status>
        <p role="status">{display.label}</p>
      </div>
      <p className="connection-note">{display.nextStep}</p>
      {display.detail && <p className="connection-note">{display.detail}</p>}
      {display.at > 0 && <p className="connection-note">Recorded {dateTime(display.at)}</p>}
      {download}
    </>
  )
}

export function WorkSourceRecovery({ recovery, token, conversation }: RecoverySource & { recovery?: ConversationTurnList["sourceRecovery"] }) {
  if (!recovery) return null
  const { source, sourceFailure, sourceRestoreFailureRecord, workspaceFailure, activityAfterCapture, checkpointPending } = recovery
  if (![source, sourceFailure, sourceRestoreFailureRecord, workspaceFailure, activityAfterCapture, checkpointPending].some(Boolean)) return null
  const download = source && (
    <DownloadSource key={`${conversation}:${source.sha256}`} token={token} conversation={conversation} source={source} />
  )
  return (
    <section aria-labelledby="recovery-heading">
      <h3 id="recovery-heading">Workspace recovery</h3>
      <dl className="inspection-grid">
        <div>
          <dt>Verified source checkpoint</dt>
          <dd>
            {source ? <time dateTime={new Date(source.capturedAt).toISOString()}>{dateTime(source.capturedAt)}</time>
              : "Unavailable"}
          </dd>
        </div>
        {source && <div><dt>Required base commit</dt><dd><BaseCommit base={source.base} /></dd></div>}
        {activityAfterCapture && <div><dt>Source coverage</dt><dd>Turn activity was recorded after this checkpoint.</dd></div>}
        {sourceFailure && <div><dt>Latest source capture</dt><dd>{checkpointFailureText(sourceFailure)}</dd></div>}
        {workspaceFailure && <div><dt>Full checkpoint failure</dt><dd>{checkpointFailureText(workspaceFailure)}</dd></div>}
        {checkpointPending && <div><dt>Full workspace checkpoint</dt><dd><Status tone="busy">Pending</Status></dd></div>}
      </dl>
      <RestoreFailure failure={sourceRestoreFailureRecord} download={download} />
    </section>
  )
}

interface WorkPanelProps {
  branch: Pick<BranchSource, "listed" | "attempt" | "onSaved">
  token: string
  conversation: string
  fresh: boolean
  focusPrompt?: boolean
  initialTurnID?: string
  recoveryScope: string | null
  submission: WorkSubmission | undefined
  onSubmissions(entries: WorkSubmission[]): void
  onAccepted(key: string): void
  onClose(): void
}

interface WorkAttentionProps {
  stale: boolean
  work: ConversationTurnList
  token: string
  conversation: string
  refresh(): void
}

function WorkAttention({ work, token, conversation, refresh, stale }: WorkAttentionProps) {
  const [notice, setNotice] = useState("")
  const turn = questionTurn(work)
  return (
    <>
      {notice && <p className="connection-note work-answer-notice" role="status">{notice}</p>}
      {turn && (
        <WorkQuestions key={turn.key} token={token} conversation={conversation}
          turnID={turn.id} onNotice={setNotice} onRefresh={refresh} stale={stale} />
      )}
    </>
  )
}

function selectedWorkTurn(selection: WorkTurnSelection | null, submission: WorkSubmission | undefined) {
  if (selection) return selection
  return submission?.kind === "receipt" ? { turnID: submission.turnID, request: 0 } : null
}

function FreshWorkRepository({ work, submission, ...source }: Omit<Parameters<typeof WorkRepositoryBinding>[0], "selectionAllowed"> & {
  work: ConversationTurnList | undefined; submission: WorkSubmission | undefined
}) {
  const selectionAllowed = Boolean(work && !submission && !work.slackConnected && work.phase === "idle" &&
    !work.sessionID && work.turns.length === 0 && work.queueDepth === 0)
  return <WorkRepositoryBinding {...source} selectionAllowed={selectionAllowed} />
}

function WorkAttentionSection({ work, error, ...source }: Omit<WorkAttentionProps, "work"> & { work?: ConversationTurnList; error: string }) {
  return <>
    {error && <p role="alert" className="field-error">Status unavailable. {error}</p>}
    {work && <ProgressSummary work={work} />}
    {work && work.pendingApprovals > 0 && work.slackConnected && (
      <p className="connection-note">Review pending approvals in the connected Slack conversation.</p>
    )}
    {work && <WorkAttention work={work} {...source} />}
  </>
}

function RecentTurns({ snapshot, error, token, conversation, refresh, prompt, selection, submission }: {
  snapshot: { work: ConversationTurnList; revision: number } | null
  error: string
  token: string
  conversation: string
  refresh(): number
  prompt: RefObject<HTMLTextAreaElement | null>
  selection: WorkTurnSelection | null
  submission: WorkSubmission | undefined
}) {
  if (!snapshot) return error ? null : <p>Reading turns…</p>
  if (!snapshot.work.turns.length && !selection && submission && submission.kind !== "receipt") {
    return <p className="connection-note">No recent turns are visible. This does not rule out an active request.</p>
  }
  return (
    <WorkTurns work={snapshot.work} readRevision={snapshot.revision} token={token} conversation={conversation}
      onRefresh={refresh} onResume={() => prompt.current?.focus()} selection={selectedWorkTurn(selection, submission)} />
  )
}

interface WorkspaceToolsProps {
  locked: boolean
  token: string
  conversation: string
  recoveryScope: string | null
  work: ConversationTurnList | undefined
  canSend: boolean
  selectedTurnID?: string
  slackConnected: boolean
  onSaved(): void
  onWorkChanged(): void
  onViewTurn(turnID: string): void
}

function WorkspaceTools({ locked, token, conversation, recoveryScope, work, canSend, selectedTurnID, slackConnected,
  onSaved, onWorkChanged, onViewTurn }: WorkspaceToolsProps) {
  return (
    <section hidden={locked} inert={locked} aria-labelledby="workspace-tools-heading">
      <h3 id="workspace-tools-heading">Workspace tools</h3>
      {work && <WorkSourceRecovery recovery={work.sourceRecovery} token={token} conversation={conversation} />}
      <WorkReview token={token} conversation={conversation} scope={recoveryScope} slackConnected={slackConnected}
        turns={work?.turns} selectedTurnID={selectedTurnID} />
      {canSend && <WorkGitHubReviewPreview token={token} conversation={conversation} />}
      {canSend && <WorkAutomation token={token} conversation={conversation} recoveryScope={recoveryScope} onSaved={onSaved}
        onWorkChanged={onWorkChanged} onViewTurn={onViewTurn} />}
    </section>
  )
}

function canCompose(work: ConversationTurnList | undefined, fresh: boolean, denied: boolean) {
  return !denied && (work ? !work.slackConnected : fresh)
}

export function WorkPanel({
  branch, token, conversation, fresh, focusPrompt, initialTurnID, recoveryScope, submission, onSubmissions, onAccepted, onClose,
}: WorkPanelProps) {
  const { snapshot, error, refresh, denied } = useWork(token, conversation)
  const work = snapshot?.work
  const heading = useRef<HTMLHeadingElement>(null)
  const prompt = useRef<HTMLTextAreaElement>(null)
  const [selection, setSelection] = useState<WorkTurnSelection | null>(() =>
    initialTurnID ? { turnID: initialTurnID, request: 0, openReply: true } : null)
  const setup = useBranchSetup({ ...branch, token, conversation, scope: recoveryScope })
  const bindingSaving = setup.state.phase !== "ready"
  const repositoryBinding = setup.state.phase === "ready" ? setup.state.binding : undefined

  function viewTurn(turnID: string) {
    setSelection(current => ({ turnID, openReply: true, request: (current?.request ?? 0) + 1 }))
  }

  /**
   * @effect Move keyboard focus to the conversation the user opened.
   * @effect-deps focusPrompt
   * @effect-side-effects Focus the composer for setup and the heading for other selections.
   * @effect-why-not-loader Focus belongs to the rendered element.
   */
  useEffect(() => { (focusPrompt ? prompt.current : heading.current)?.focus() }, [focusPrompt])

  const slackConnected = Boolean(work?.slackConnected)
  const canSend = canCompose(work, fresh, denied)
  return (
    <section className="settings-section inspection-panel" aria-labelledby="inspection-heading">
      <div className="work-actions work-panel-heading">
        <h2 ref={heading} tabIndex={-1} id="inspection-heading">Conversation</h2>
        <Button variant="outline" onPress={refresh}>Refresh status</Button>
        <Button variant="ghost" onPress={onClose}>Close conversation</Button>
      </div>

      {/* Anything waiting on the user comes before anything they can start. */}
      <WorkAttentionSection work={work} stale={Boolean(error)} error={error} token={token} conversation={conversation} refresh={refresh} />

      {/* Keep the selected reply above the follow-up form. */}
      <h3 id="work-recent-turns" tabIndex={-1}>Recent turns</h3>
      <RecentTurns snapshot={snapshot} error={error} token={token} conversation={conversation} refresh={refresh}
        prompt={prompt} selection={selection} submission={submission} />

      <FreshWorkRepository work={work} submission={submission} setup={setup} />

      {/* The request the user is most likely here to send. */}
      {canSend && <WorkComposer onActivity={refresh} token={token} conversation={conversation} scope={recoveryScope}
        submission={submission} onSubmissions={onSubmissions} promptRef={prompt} bindingSaving={bindingSaving} onAccepted={turnID => {
        onAccepted(conversation)
        refresh()
        viewTurn(turnID)
      }} />}
      {slackConnected && <p className="connection-note">Send follow-up requests in the connected Slack conversation.</p>}

      {/* Everything that acts on the durable workspace rather than a single turn. */}
      <details className="workspace-review">
        <summary>Workspace inspection and diagnostics</summary>
        <p className="conversation-key">{conversation}</p>
        <WorkSummary work={work} />
        <WorkReadiness token={token} conversation={conversation} binding={repositoryBinding} />
      </details>
      <WorkspaceTools locked={bindingSaving || repositoryBinding?.status === "pending"} token={token} conversation={conversation} recoveryScope={recoveryScope} work={work}
        canSend={canSend} selectedTurnID={selectedWorkTurn(selection, submission)?.turnID} slackConnected={slackConnected}
        onSaved={() => onAccepted(conversation)} onWorkChanged={refresh} onViewTurn={viewTurn} />

    </section>
  )
}
