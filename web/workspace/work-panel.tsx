import { useCallback, useEffect, useRef, useState } from "react"
import { Button, Status } from "@aboiteau/ui"
import type { ConversationTurnList } from "../../src/conversation/turn-list"
import { workAttentionLabel, workProgressLabel } from "../../src/work-progress"
import type { SourceCheckpointReceipt } from "../../src/workspace-source-checkpoint"
import { dateTime, errorMessage, readCheckpointPatch, readWork } from "./work-data"
import { savePatch } from "./save-patch"
import { WorkComposer } from "./work-composer"
import { WorkQuestions } from "./work-questions"
import { WorkReview } from "./work-review"
import { WorkTurns, type WorkTurnSelection } from "./work-turns"
import { WorkAutomation } from "./work-automation"
import { WorkGitHubReviewPreview } from "./work-github-review-preview"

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

function useWork(token: string, conversation: string) {
  const [snapshot, setSnapshot] = useState<{ work: ConversationTurnList; revision: number } | null>(null)
  const [error, setError] = useState("")
  const [revision, setRevision] = useState(0)
  const latestRevision = useRef(0)
  const polling = useRef(false)

  /**
   * @effect Refresh durable turn status while the selected conversation has active work.
   * @effect-deps token, conversation, revision
   * @effect-side-effects Abort the in-flight GET and clear the next poll on cleanup.
   * @effect-why-not-loader The selection and refresh action live in this workspace.
   */
  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    async function refresh() {
      try {
        const result = await readWork(token, conversation, controller.signal)
        if (controller.signal.aborted) return
        setSnapshot({ work: result, revision })
        setError("")
        polling.current = hasPendingWork(result)
      } catch (cause) {
        if (controller.signal.aborted) return
        setError(errorMessage(cause))
      }
      if (polling.current) timer = setTimeout(() => void refresh(), 5000)
    }
    void refresh()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [token, conversation, revision])

  const refresh = useCallback(() => {
    const nextRevision = ++latestRevision.current
    setRevision(nextRevision)
    return nextRevision
  }, [])

  return { snapshot, error, refresh }
}

function ProgressSummary({ work }: { work: ConversationTurnList }) {
  const attention = work.attention ?? (work.settlementBlocked ? "settlement" : undefined)
  return (
    <div className="work-summary-status" role="status">
      <Status>{phaseLabels[work.phase]}</Status>
      {work.lastProgress && <p>Last progress · {workProgressLabel[work.lastProgress.kind]}</p>}
      {attention && <p className={attention === "settlement" ? "field-error" : "connection-note"}>{workAttentionLabel[attention]}</p>}
    </div>
  )
}

function WorkSummary({ work }: { work: ConversationTurnList }) {
  const progress = work.lastProgress
  return (
    <>
      <ProgressSummary work={work} />
      <dl className="inspection-grid">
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
      {work.pendingApprovals > 0 && work.slackConnected && (
        <p className="connection-note">Review pending approvals in the connected Slack conversation.</p>
      )}
    </>
  )
}

type RecoverySource = { token: string; conversation: string }

function DownloadSource({ source, token, conversation }: RecoverySource & { source: SourceCheckpointReceipt }) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState("")

  async function download() {
    setPending(true)
    setError("")
    try {
      savePatch(await readCheckpointPatch(token, conversation, source), source.commit)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally { setPending(false) }
  }
  return (
    <div className="work-actions">
      <Button size="sm" variant="outline" pending={pending} pendingLabel="Downloading source…" onPress={download}>Download checkpoint source</Button>
      {error && <p role="alert" className="field-error">{error}</p>}
    </div>
  )
}

function WorkSourceRecovery({ recovery, token, conversation }: RecoverySource & { recovery?: ConversationTurnList["sourceRecovery"] }) {
  if (!recovery) return null
  const { source, sourceFailure, workspaceFailure, activityAfterCapture } = recovery
  if (!source && !sourceFailure && !workspaceFailure) return null
  return (
    <>
      <dl className="inspection-grid">
        {source ? <>
          <div><dt>Verified source checkpoint</dt><dd>{dateTime(source.capturedAt)}</dd></div>
          <div><dt>Required base commit</dt><dd><code>{source.base}</code></dd></div>
        </> : <div><dt>Verified source checkpoint</dt><dd>Unavailable</dd></div>}
        {activityAfterCapture && <div><dt>Source coverage</dt><dd>Turn activity was recorded after this checkpoint.</dd></div>}
        {sourceFailure && <div><dt>Latest source capture</dt><dd>{checkpointFailureLabel[sourceFailure.reason]}</dd></div>}
        {workspaceFailure && <div><dt>Full checkpoint failure phase</dt><dd>{workspaceFailure.phase} · {checkpointFailureLabel[workspaceFailure.reason]}</dd></div>}
      </dl>
      {source && <DownloadSource key={`${conversation}:${source.sha256}`} token={token} conversation={conversation} source={source} />}
    </>
  )
}

const checkpointFailureLabel = { timeout: "Timed out", unavailable: "Unavailable", size_limit: "Size limit exceeded" }

interface WorkPanelProps {
  token: string
  conversation: string
  fresh: boolean
  onAccepted(key: string): void
  onClose(): void
}

function questionSession(work: ConversationTurnList): string | undefined {
  if (work.slackConnected) return undefined
  if (work.phase === "running" || work.phase === "settling") return work.sessionID ?? undefined
  return undefined
}

interface WorkAttentionProps {
  work: ConversationTurnList
  token: string
  conversation: string
  refresh(): void
}

function WorkAttention({ work, token, conversation, refresh }: WorkAttentionProps) {
  const [notice, setNotice] = useState("")
  const session = questionSession(work)
  return (
    <>
      <p className="connection-note work-answer-notice" role="status">{notice}</p>
      {session && (
        <WorkQuestions key={`${session}:${work.activeTurnID ?? ""}`} token={token} conversation={conversation}
          turnID={work.activeTurnID} onNotice={setNotice} onRefresh={refresh} />
      )}
    </>
  )
}

export function WorkPanel({ token, conversation, fresh, onAccepted, onClose }: WorkPanelProps) {
  const { snapshot, error, refresh } = useWork(token, conversation)
  const work = snapshot?.work
  const heading = useRef<HTMLHeadingElement>(null)
  const prompt = useRef<HTMLTextAreaElement>(null)
  const [selection, setSelection] = useState<WorkTurnSelection | null>(null)

  /**
   * @effect Move keyboard focus to the conversation the user opened.
   * @effect-deps none
   * @effect-side-effects Focus the panel heading once per selection.
   * @effect-why-not-loader Focus belongs to the rendered element.
   */
  useEffect(() => { heading.current?.focus() }, [])

  const canSend = work ? !work.slackConnected : fresh
  return (
    <section className="settings-section inspection-panel" aria-labelledby="inspection-heading">
      <div className="work-actions work-panel-heading">
        <h2 ref={heading} tabIndex={-1} id="inspection-heading">Conversation</h2>
        <Button variant="outline" onPress={refresh}>Refresh status</Button>
        <Button variant="ghost" onPress={onClose}>Close conversation</Button>
      </div>
      <p className="conversation-key">{conversation}</p>
      <p role="alert" className="field-error">{error && `Status unavailable. ${error}`}</p>
      {work && (
        <>
          <WorkSummary work={work} />
          <WorkSourceRecovery recovery={work.sourceRecovery} token={token} conversation={conversation} />
          <WorkAttention work={work} token={token} conversation={conversation} refresh={refresh} />
        </>
      )}
      {canSend && <>
        <WorkComposer token={token} conversation={conversation} promptRef={prompt} onAccepted={() => {
          onAccepted(conversation)
          refresh()
        }} />
        <WorkAutomation token={token} conversation={conversation} onSaved={() => onAccepted(conversation)}
          onWorkChanged={refresh} onViewTurn={(turnID) => setSelection((current) => ({ turnID, request: (current?.request ?? 0) + 1 }))} />
        <WorkGitHubReviewPreview token={token} conversation={conversation} />
      </>}
      {work?.slackConnected && <p className="connection-note">Send follow-up requests in the connected Slack conversation.</p>}
      <WorkReview token={token} conversation={conversation} />
      <h3>Recent turns</h3>
      {snapshot ? (
        <WorkTurns work={snapshot.work} readRevision={snapshot.revision} token={token} conversation={conversation}
          onRefresh={refresh} onResume={() => prompt.current?.focus()} selection={selection} />
      ) : !error && <p>Reading turns…</p>}
    </section>
  )
}
