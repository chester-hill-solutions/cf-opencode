import { useId, useRef, useState, type FormEvent } from "react"
import { Button, Textarea } from "@aboiteau/ui"
import type { PendingQuestion } from "../../src/questions"
import { PERMISSION_FEEDBACK_MAX } from "../shared/contracts/questions"
import type { FormValue } from "../../src/slack-forms"
import { isSecretField } from "../shared/contracts/slack-forms"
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
const decisionHelp: Record<PermissionDecision, string> = {
  once: "Allow only this request.",
  always: "Always allow saves these rules for this OpenCode project. Other pending and future matches may run without asking, even in other sessions.",
  reject: "Reject can also deny other requests from this step. Your note goes to the agent. Keep secrets out.",
  allow_repository_inspection: "Allow up to 200 structured reads, listings and searches in this turn’s bound repository for up to 30 minutes.",
  use_repository_tools: "Reject this shell call and ask the agent to use repository tools. Other requests from this step can also be denied.",
}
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

function hasSaveRules(request: Approval) {
  return typeof request.action === "string" && request.action.trim() && Array.isArray(request.save) &&
    request.save.length > 0 && request.save.every(entry => typeof entry === "string" && entry.trim())
}

function DecisionScope({ request, selected }: { request: Approval; selected: PermissionDecision }) {
  return <div className="question-scope" role="status">
    <p className="connection-note">{decisionHelp[selected]}</p>
    {selected === "always" && <>
      <strong>Patterns for {request.action}</strong>
      <ul>{request.save?.map((pattern, index) => <li key={index}><code className="whitespace-break-spaces">{pattern}</code></li>)}</ul>
    </>}
  </div>
}

function permissionOptions(request: Approval) {
  return [...new Set(request.options.filter(isDecision))].filter(option => option !== "always" || hasSaveRules(request))
}

function PermissionQuestion({ request, disabled, send }: AnswerFormProps<Approval>) {
  const [decision, select] = useState<PermissionDecision | null>(null)
  const id = useId()
  const [message, setMessage] = useState("")
  const options = permissionOptions(request)
  const selected = decision && options.includes(decision) ? decision : null
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!selected || disabled) return
    if (selected === "reject" && message.trim()) send({ decision: selected, message: message.trim() })
    else send({ decision: selected })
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
        {selected && <DecisionScope request={request} selected={selected} />}
        {selected === "reject" && (
          <div className="question-field">
            <label htmlFor={id + "-reason"}>Reason for the agent (optional)</label>
            <Textarea id={id + "-reason"} rows={2} autoComplete="off" maxLength={PERMISSION_FEEDBACK_MAX} value={message}
              onChange={event => setMessage(event.target.value)} />
          </div>
        )}
        {options.length
          ? <Button type="submit" isDisabled={disabled || !selected}>Send decision</Button>
          : <p className="connection-note">This request has no decision this panel can send.</p>}
      </fieldset>
    </form>
  )
}

export type AnswerOutcome = "answered" | "stale" | "unconfirmed" | "forbidden" | "edit"

interface QuestionCardProps {
  token: string
  conversation: string
  question: PendingQuestion
  disabled: boolean
  begin(): boolean
  onOutcome(id: string, outcome: AnswerOutcome, decision?: PermissionDecision): void
}

function answerFailure(cause: unknown): AnswerOutcome | string {
  if (!(cause instanceof ApiError) || cause.status >= 500) return "unconfirmed"
  if (cause.status === 401 || cause.status === 403) return "forbidden"
  if (cause.status === 409 && staleCodes.has(cause.message)) return "stale"
  if (cause.status === 409) return "unconfirmed"
  if (cause.message === "invalid_answer") return "Check the answer against the form’s requirements."
  return errorMessage(cause)
}

export function QuestionCard({ token, conversation, question, disabled, begin, onOutcome }: QuestionCardProps) {
  const sending = useRef(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState("")

  async function send(answer: QuestionAnswer) {
    if (disabled || sending.current || !begin()) return
    sending.current = true
    setPending(true)
    setError("")
    try {
      await sendAnswer(token, conversation, question, answer)
      onOutcome(question.id, "answered", "decision" in answer ? answer.decision : undefined)
    } catch (cause) {
      const failure = answerFailure(cause)
      if (failure === "stale" || failure === "unconfirmed" || failure === "forbidden") onOutcome(question.id, failure)
      else {
        setError(failure)
        onOutcome(question.id, "edit")
      }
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
      {pending && <p role="status">Sending…</p>}
      <p role="alert" className="field-error">{error}</p>
    </div>
  )
}
