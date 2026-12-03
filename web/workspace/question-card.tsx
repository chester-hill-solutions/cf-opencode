import { useId, useRef, useState, type FormEvent } from "react"
import { Button } from "@aboiteau/ui"
import type { PendingQuestion } from "../../src/questions"
import { isSecretField, type FormValue } from "../../src/slack-forms"
import { ApiError } from "../shared/api"
import { QuestionFieldInput } from "./question-field"
import { defaults, getValue, isAnswerable, questionValues, visibleQuestionFields } from "./question-values"
import { errorMessage, sendAnswer, type PermissionDecision, type QuestionAnswer } from "./work-data"

type Question = Extract<PendingQuestion, { kind: "question" }>
type Approval = Extract<PendingQuestion, { kind: "permission" }>
const decisions = {
  once: "Allow once",
  always: "Always allow",
  reject: "Reject",
  allow_repository_inspection: "Allow repository inspection",
  use_repository_tools: "Use repository tools",
} satisfies Record<PermissionDecision, string>
const staleCodes = new Set(["stale", "not_pending", "foreign_turn"])

function isDecision(option: string): option is PermissionDecision {
  return Object.hasOwn(decisions, option)
}

interface AnswerFormProps<T> {
  request: T
  disabled: boolean
  send(answer: QuestionAnswer): void
}

function FormQuestion({ request, disabled, send }: AnswerFormProps<Question>) {
  const fields = request.fields ?? []
  const [values, setValues] = useState(() => defaults(fields))
  const [error, setError] = useState("")
  const visible = visibleQuestionFields(fields, values)
  const canAnswer = visible.some(isAnswerable) && !visible.some((field) => field.required && !isAnswerable(field))

  function change(key: string, value: FormValue | undefined) {
    setError("")
    setValues((current) => {
      const next = { ...current }
      if (value === undefined) delete next[key]
      else return { ...next, [key]: value }
      return next
    })
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!canAnswer || disabled) return
    const answer = questionValues(visible, values)
    if ("error" in answer) return setError(answer.error)
    send(answer)
  }

  return (
    <form onSubmit={submit}>
      <fieldset disabled={disabled} className="question-form">
        <legend>{request.prompt}</legend>
        {fields.some(isSecretField) && (
          <p className="connection-note">Secret values are encrypted and sent to the agent only as a vault reference.</p>
        )}
        {visible.map((field) => isAnswerable(field)
          ? <QuestionFieldInput key={field.key} field={field} value={getValue(values, field.key)}
              change={(value) => change(field.key, value)} />
          : <p key={field.key} className="connection-note">{field.title ?? field.key} requires an answer outside this panel.</p>
        )}
        {!visible.length && <p className="connection-note">This question has no browser-answerable fields.</p>}
        <p role="alert" className="field-error">{error}</p>
        {canAnswer && <Button type="submit">Send answer</Button>}
      </fieldset>
    </form>
  )
}

function PermissionQuestion({ request, disabled, send }: AnswerFormProps<Approval>) {
  const [decision, select] = useState<PermissionDecision | null>(null)
  const id = useId()
  const options = request.options.filter(isDecision)
  const selected = decision && options.includes(decision) ? decision : null
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (selected && !disabled) send({ decision: selected })
  }
  return (
    <form onSubmit={submit}>
      <fieldset disabled={disabled} className="question-form" aria-describedby={id}>
        <legend>Permission request</legend>
        <p id={id} className="permission-prompt">{request.prompt}</p>
        {options.map((option) => (
          <label key={option} className="question-option">
            <input type="radio" name={id} required checked={option === selected} onChange={() => select(option)} />
            {decisions[option]}
          </label>
        ))}
        {options.length
          ? <Button type="submit">Send decision</Button>
          : <p className="connection-note">This request has no decision this panel can send.</p>}
      </fieldset>
    </form>
  )
}

export type AnswerOutcome = "answered" | "stale" | "unconfirmed"

interface QuestionCardProps {
  token: string
  conversation: string
  question: PendingQuestion
  disabled: boolean
  onOutcome(id: string, outcome: AnswerOutcome): void
}

function answerFailure(cause: unknown): AnswerOutcome | string {
  if (!(cause instanceof ApiError) || cause.status >= 500) return "unconfirmed"
  if (cause.status === 409 && staleCodes.has(cause.message)) return "stale"
  if (cause.message === "invalid_answer") return "Check the answer against the form’s requirements."
  return errorMessage(cause)
}

export function QuestionCard({ token, conversation, question, disabled, onOutcome }: QuestionCardProps) {
  const sending = useRef(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState("")

  async function send(answer: QuestionAnswer) {
    if (disabled || sending.current) return
    sending.current = true
    setPending(true)
    setError("")
    try {
      await sendAnswer(token, conversation, question, answer)
      onOutcome(question.id, "answered")
    } catch (cause) {
      const failure = answerFailure(cause)
      if (failure === "stale" || failure === "unconfirmed") onOutcome(question.id, failure)
      else setError(failure)
    } finally {
      sending.current = false
      setPending(false)
    }
  }

  const form = { disabled: disabled || pending, send: (answer: QuestionAnswer) => void send(answer) }
  return (
    <div className="question-card">
      {question.kind === "permission"
        ? <PermissionQuestion request={question} {...form} />
        : <FormQuestion request={question} {...form} />}
      {pending && <p>Sending…</p>}
      <p role="alert" className="field-error">{error}</p>
    </div>
  )
}
