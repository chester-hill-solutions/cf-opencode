import { WorkExtensionCard, type ExtensionNotice } from "./work-extension"
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FocusEvent, type SetStateAction } from "react"
import { Button } from "@aboiteau/ui"
import type { PendingQuestion, WorkExtension } from "../../src/questions"
import { QuestionCard, type AnswerOutcome } from "./question-card"
import type { ConversationTurnList } from "../../src/conversation/turn-list"
import { ApiError } from "../shared/api"
import { createQuestionRetrySchedule, errorMessage, readQuestions, type PermissionDecision } from "./work-data"

// Form questions can block a turn even when pendingApprovals is zero.
export function questionTurn(work?: ConversationTurnList) {
  if (!work?.sessionID || !work.activeTurnID || work.slackConnected !== false) return
  if (!["running", "settling"].includes(work.phase)) return
  const active = work.turns.find(turn => turn.id === work.activeTurnID)
  if (!active || !canAnswerTurn(active, work.sessionID)) return
  return { id: active.id, key: JSON.stringify([work.sessionID, active.id]) }
}

function canAnswerTurn(turn: ConversationTurnList["turns"][number], session: string) {
  return turn.sessionID === session && !turn.cancellation.requested &&
    ["running", "dispatched"].includes(turn.state)
}

function ownerRequest(request: WorkExtension | undefined, turnID: string, browserWork: boolean) {
  return browserWork && request?.turnID === turnID ? request : undefined
}

type TurnNotice = ExtensionNotice | { inspectionID: string; message: string }

function isInspectionPermission(item: PendingQuestion) {
  return item.kind === "permission" &&
    (item.action === "repository_inspection" || item.options.includes("allow_repository_inspection"))
}

function keepInspectionVisible({ target, relatedTarget }: FocusEvent<HTMLDivElement>) {
  if (!target.matches("input[type=radio]:focus-visible")) return
  const label = target.closest("label")
  const group = target.closest("fieldset")
  if (!label || !group) return

  const bounds = group.getBoundingClientRect()
  const { top, bottom } = !group.contains(relatedTarget) && bounds.height <= window.innerHeight
    ? bounds : label.getBoundingClientRect()
  // Stop any scroll left by the previous Tab, even if the choice is visible right now.
  const shift = top < 0 ? Math.floor(top) : Math.max(0, Math.ceil(bottom) - window.innerHeight)
  window.scrollTo({ top: window.scrollY + shift, behavior: "instant" })
}

function reconcileTurnNotice(notice: TurnNotice | undefined, request: WorkExtension | undefined, items: PendingQuestion[]) {
  if (!notice) return
  if ("inspectionID" in notice) {
    const pending = items.some(item => item.id !== notice.inspectionID && isInspectionPermission(item))
    return pending ? undefined : notice
  }
  if (!request) return notice
  if (notice.id !== request.id) return undefined
  const { id, minutes, status } = request
  if (!notice.unconfirmed || (status !== "granted" && status !== "declined")) return notice
  return { id, message: `The ${minutes}-minute extension was ${status}.` }
}

function useQuestionList(browserWork: boolean) {
  const [list, commitList] = useState({
    items: [] as PendingQuestion[],
    extension: undefined as WorkExtension | undefined,
    error: "",
    checking: true,
  })
  const heading = useRef<HTMLHeadingElement>(null)
  const focusedAction = useRef<HTMLButtonElement | HTMLInputElement | null>(null)
  const setList = useCallback((next: SetStateAction<typeof list>) => {
    // Only Work retry, time and inspection controls participate in focus recovery.
    const panel = browserWork ? heading.current?.parentElement : null
    focusedAction.current = panel?.querySelector<HTMLButtonElement | HTMLInputElement>(
      ":scope > .work-actions > button:focus, :scope > .question-card > .work-actions > button:focus, " +
      ":scope > [data-inspection-request] input[type=radio]:focus",
    ) ?? null
    commitList(next)
  }, [browserWork])

  /**
   * @effect Keep keyboard navigation in this turn when a focused action disappears.
   * @effect-deps list
   * @effect-side-effects Focus and center the questions heading only if focus fell to the page.
   * @effect-why-not-loader Removal and the resulting focus are observable after the DOM commit.
   */
  useLayoutEffect(() => {
    const action = focusedAction.current
    focusedAction.current = null
    const target = heading.current
    if (!action || action.isConnected || document.activeElement !== document.body || !target) return
    target.focus({ preventScroll: true })
    if (document.activeElement === target) {
      target.scrollIntoView({ behavior: "instant", block: "center", inline: "nearest" })
    }
  }, [list])

  return { list, setList, heading }
}

function useQuestions(token: string, conversation: string, turnID: string, onWaiting?: (value: boolean) => void) {
  const browserWork = !onWaiting && !token
  const { list, setList, heading } = useQuestionList(browserWork)
  // The session/turn key owns this feedback even while reconciliation hides the card.
  const [turnNotice, setTurnNotice] = useState<TurnNotice>()
  const [revision, setRevision] = useState(0)
  const removed = useRef(new Set<string>())
  const answering = useRef(false)
  const read = useRef<AbortController | null>(null)

  /**
   * @effect Read pending interactions for the active turn while its panel is open.
   * @effect-deps token, conversation, turnID, revision, onWaiting, browserWork, setList
   * @effect-side-effects Abort the read and clear the next poll on cleanup.
   * @effect-why-not-loader Pending questions change during execution without navigation.
   */
  useEffect(() => {
    const controller = new AbortController()
    read.current = controller
    let timer: ReturnType<typeof setTimeout> | undefined
    const retries = createQuestionRetrySchedule()
    async function poll() {
      if (controller.signal.aborted) return
      try {
        const data = await readQuestions(token, conversation, controller.signal)
        if (controller.signal.aborted) return
        retries.reset()
        const items = data.questions.filter((question) =>
          question.turnID === turnID && !removed.current.has(question.id),
        )
        const extension = ownerRequest(data.extension, turnID, browserWork)
        setTurnNotice(current => reconcileTurnNotice(current, extension, items))
        setList({ items, extension, error: "", checking: false })
        onWaiting?.(items.length > 0)
      } catch (cause) {
        if (controller.signal.aborted) return
        onWaiting?.(true)
        if (cause instanceof ApiError && [401, 403, 409].includes(cause.status)) {
          setList({ items: [], extension: undefined, checking: false, error: "This request is no longer available here. Check access in Work." })
          return
        }
        setList((current) => ({ ...current, extension: undefined, checking: false, error: errorMessage(cause) }))
        const retryDelay = retries.failed()
        if (retryDelay !== null) timer = setTimeout(() => void poll(), retryDelay)
        return
      }
      timer = setTimeout(() => void poll(), 5000)
    }
    void poll()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [token, conversation, turnID, revision, onWaiting, browserWork, setList])

  // One decision can also resolve sibling permissions. Fence the entire list until a new read.
  function begin() {
    if (answering.current) return false
    answering.current = true
    read.current?.abort()
    setList(current => ({ ...current, checking: true }))
    return true
  }

  function reconcile(reset?: string, outcome?: AnswerOutcome) {
    answering.current = false
    read.current?.abort()
    // A stale choice can still have a live request with a narrower set of options.
    if (outcome === "answered" && reset !== undefined) removed.current.add(reset)
    setList((current) => ({
      extension: undefined,
      items: current.items.filter(({ id }) => id !== reset),
      error: "",
      checking: true,
    }))
    setRevision((current) => current + 1)
  }

  return { ...list, heading, turnNotice, setTurnNotice, begin, reconcile }
}

const resultNotice: Record<AnswerOutcome, string> = {
  answered: "Answer sent.",
  edit: "",
  forbidden: "You’re not authorized to answer this request. Review access in Work.",
  stale: "This request changed or is no longer pending.",
  unconfirmed: "The answer could not be confirmed. Review current requests before trying again.",
}

const decisionNotice: Record<PermissionDecision, string> = {
  once: "Allowed once.",
  always: "Project permission saved.",
  reject: "Request rejected.",
  allow_repository_inspection: "Repository inspection allowed for this turn.",
  use_repository_tools: "Shell request rejected. Repository tools suggested.",
}

interface WorkQuestionsProps {
  token: string
  conversation: string
  turnID: string
  stale: boolean
  inline?: {
    onWaiting(value: boolean): void
    expected: boolean
  }
  onNotice(message: string): void
  onRefresh(): void
}

function quiet(inline: WorkQuestionsProps["inline"], items: PendingQuestion[], error: string) {
  return inline && !inline.expected && !items.length && !error
}

function QuestionStatus({ count, checking, error, retry }: {
  count: number; checking: boolean; error: string; retry(): void
}) {
  if (error) return (
    <div className="work-actions">
      <p role="alert" className="field-error">
        {error === "questions_unavailable" ? "Questions are temporarily unavailable." : error}
      </p>
      <Button size="sm" variant="outline" onPress={retry}>Refresh questions</Button>
    </div>
  )
  if (count) return (
    <p className="connection-note question-count" role="status">
      {count} {count === 1 ? "request needs" : "requests need"} an answer.
    </p>
  )
  return <p className="connection-note">{checking ? "Checking for questions…" : "No requests are available to answer here."}</p>
}

function TurnStatus({ notice }: { notice: TurnNotice | undefined }) {
  if (!notice) return null
  return <p className="connection-note work-answer-notice" role="status">{notice.message}</p>
}

export function WorkQuestions({ token, conversation, turnID, onNotice, onRefresh, inline, stale }: WorkQuestionsProps) {
  const { items, extension, turnNotice, setTurnNotice, error, checking, begin, reconcile, heading } =
    useQuestions(token, conversation, turnID, inline?.onWaiting)

  const notified = useRef(false)
  function clearNotice() {
    if (!notified.current) return
    setTurnNotice(undefined)
    onNotice("")
    notified.current = false
  }

  function applyOutcome(id: string, outcome: AnswerOutcome, decision?: PermissionDecision) {
    if (!heading.current) return
    reconcile(outcome === "unconfirmed" || outcome === "edit" ? undefined : id, outcome)
    notified.current = true
    if (!inline && outcome === "answered" && decision === "allow_repository_inspection") {
      setTurnNotice({ inspectionID: id, message: decisionNotice[decision] })
      onNotice("")
    } else {
      setTurnNotice(undefined)
      onNotice(decision ? decisionNotice[decision] : resultNotice[outcome])
    }
    onRefresh()
    heading.current.focus()
  }

  function finishExtension(notice: ExtensionNotice) {
    if (!heading.current || extension?.id !== notice.id) return
    notified.current = true
    reconcile()
    onNotice("")
    setTurnNotice(notice)
    onRefresh()
    heading.current?.focus()
  }

  if (!extension && quiet(inline, items, error)) return null
  const disabled = stale || checking || Boolean(error)
  return <>
    <TurnStatus notice={turnNotice} />
    <section className="work-questions" aria-labelledby="questions-heading" onChangeCapture={clearNotice}>
      <h3 id="questions-heading" ref={heading} tabIndex={-1}>Questions and approvals</h3>
      {extension && <WorkExtensionCard key={extension.id} request={extension} conversation={conversation}
        disabled={disabled} begin={begin} finish={finishExtension} />}
      {(!extension || items.length > 0 || error) && (
        <QuestionStatus count={items.length} error={error} checking={checking} retry={() => reconcile()} />
      )}
      {items.map((question) => {
        const key = JSON.stringify(question)
        const card = <QuestionCard key={key} question={question} token={token} conversation={conversation}
          disabled={disabled} begin={begin} onOutcome={applyOutcome} />
        return !inline && !token && isInspectionPermission(question)
          ? <div key={key} className="contents" data-inspection-request onFocus={keepInspectionVisible}>{card}</div>
          : card
      })}
    </section>
  </>
}
