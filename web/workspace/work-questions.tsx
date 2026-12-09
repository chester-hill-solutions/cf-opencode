import { useEffect, useRef, useState } from "react"
import { Button } from "@aboiteau/ui"
import type { PendingQuestion } from "../../src/questions"
import { QuestionCard, type AnswerOutcome } from "./question-card"
import { createQuestionRetrySchedule, errorMessage, readQuestions } from "./work-data"

function useQuestions(token: string, conversation: string, turnID: string | null) {
  const [{ items, error, checking }, setList] = useState({
    items: [] as PendingQuestion[],
    error: "",
    checking: true,
  })
  const [revision, setRevision] = useState(0)
  const removed = useRef(new Set<string>())
  const read = useRef<AbortController | null>(null)

  /**
   * @effect Read pending interactions for the active turn while its panel is open.
   * @effect-deps token, conversation, turnID, revision
   * @effect-side-effects Abort the read and clear the next poll on cleanup.
   * @effect-why-not-loader Pending questions change during execution without navigation.
   */
  useEffect(() => {
    const controller = new AbortController()
    read.current = controller
    let timer: ReturnType<typeof setTimeout> | undefined
    const retries = createQuestionRetrySchedule()
    async function poll() {
      try {
        const data = await readQuestions(token, conversation, controller.signal)
        if (controller.signal.aborted) return
        retries.reset()
        const items = data.questions.filter((question) =>
          (question.turnID ?? null) === turnID && !removed.current.has(question.id),
        )
        setList({ items, error: "", checking: false })
      } catch (cause) {
        if (controller.signal.aborted) return
        setList((current) => ({ ...current, checking: false, error: errorMessage(cause) }))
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
  }, [token, conversation, turnID, revision])

  function reconcile(resolved?: string) {
    read.current?.abort()
    if (resolved !== undefined) removed.current.add(resolved)
    setList((current) => ({
      items: current.items.filter(({ id }) => id !== resolved),
      error: "",
      checking: true,
    }))
    setRevision((current) => current + 1)
  }

  return { items, error, checking, reconcile }
}

const resultNotice: Record<AnswerOutcome, string> = {
  answered: "Answer sent.",
  stale: "This request is no longer pending. Checking the current requests.",
  unconfirmed: "The answer could not be confirmed. Checking whether the request is still pending.",
}

interface WorkQuestionsProps {
  token: string
  conversation: string
  turnID: string | null
  onNotice(message: string): void
  onRefresh(): void
}

export function WorkQuestions({ token, conversation, turnID, onNotice, onRefresh }: WorkQuestionsProps) {
  const { items, error, checking, reconcile } = useQuestions(token, conversation, turnID)
  const heading = useRef<HTMLHeadingElement>(null)

  function applyOutcome(id: string, outcome: AnswerOutcome) {
    reconcile(outcome === "unconfirmed" ? undefined : id)
    onNotice(resultNotice[outcome])
    onRefresh()
    heading.current?.focus()
  }

  return (
    <section className="work-questions" aria-labelledby="questions-heading">
      <h3 id="questions-heading" ref={heading} tabIndex={-1}>Questions and approvals</h3>
      {items.length > 0 && (
        <p className="connection-note question-count" role="status">
          {items.length} {items.length === 1 ? "request needs" : "requests need"} an answer.
        </p>
      )}
      {error && (
        <div className="work-actions">
          <p role="alert" className="field-error">
            {error === "questions_unavailable" ? "Questions are temporarily unavailable." : error}
          </p>
          <Button size="sm" variant="outline" onPress={() => reconcile()}>Refresh questions</Button>
        </div>
      )}
      {!items.length && !error && <p className="connection-note">{checking ? "Checking for questions…" : "Nothing is waiting for an answer."}</p>}
      {items.map((question) => (
        <QuestionCard key={question.id} question={question} token={token} conversation={conversation}
          disabled={checking || Boolean(error)} onOutcome={applyOutcome} />
      ))}
    </section>
  )
}
