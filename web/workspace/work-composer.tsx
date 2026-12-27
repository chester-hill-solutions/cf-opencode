import { useEffect, useRef, useState, type FormEvent, type ReactNode, type Ref } from "react"
import { Button, FieldError } from "@aboiteau/ui"
import type { WorkOrderDetails } from "../../src/work-order"
import { parseConversationKey } from "../shared/contracts/tenancy"
import { ChatInput } from "../chat/composer"
import { ApiError } from "../shared/api"
import { sameBinding, scopeKey, trackWrite } from "../shared/agent-scope"
import { sessionSnapshot } from "../shared/session"
import { errorMessage, submitWork } from "./work-data"
import { LocalRequestReference } from "./recent-requests"
import { normalizeWorkRequest, WorkRequestFields, type WorkRequestDraft } from "./work-order-fields"
import {
  replaceWorkSubmission, submissionCanReplay, temporaryRecovery, workPromptFingerprint, type PendingSubmission, type WorkSubmission,
} from "./work-submissions"

interface ComposerProps {
  token: string
  conversation: string
  scope: string | null
  submission: WorkSubmission | undefined
  promptRef: Ref<HTMLTextAreaElement>
  bindingSaving: boolean
  onActivity?(): void
  onSubmissions(entries: WorkSubmission[]): void
  onAccepted(turnID: string, text: string): void
  chat?: { onDirty(value: boolean): void; queued: boolean; controls?: ReactNode }
}

function activeScope(conversation: string) {
  const agent = parseConversationKey(conversation)
  const current = sessionSnapshot()
  return agent && current.status === "signed-in" && sameBinding(current.session, agent) ? scopeKey(current.session) : null
}

async function prepareSubmission(
  conversation: string, submission: WorkSubmission | undefined, { text, workOrder }: WorkRequestDraft, asNew: boolean,
): Promise<PendingSubmission> {
  if (!asNew && submission && submission.kind !== "receipt") {
    if (!submissionCanReplay(submission)) throw new Error("The receipt lookup window has expired. Check recent activity.")
    if (await workPromptFingerprint(submission.key, text, workOrder) !== submission.fingerprint) {
      throw new Error("Enter the same request text and any work order details to check the receipt.")
    }
    if (!submissionCanReplay(submission)) throw new Error("The receipt lookup window has expired. Check recent activity.")
    return submission
  }
  const key = crypto.randomUUID()
  const fingerprint = await workPromptFingerprint(key, text, workOrder)
  return { kind: "pending", conversation, key, fingerprint, startedAt: Date.now(),
    ...workOrder && "retainGoal" in workOrder ? { chat: true } : {} }
}

function recoveryInstructions(submission: WorkSubmission): string {
  if (submission.kind === "conflict") return "We couldn’t verify that this matches the previous request. It may already be running."
  if (submission.kind === "missing") return "No receipt was found. The request may already be running."
  if (!submissionCanReplay(submission)) return "The seven-day receipt lookup window has expired. Check recent activity before sending again."
  const input = submission.chat ? "message" : "request and any work order details"
  return `Your request may already be running. Enter the same ${input} to check its receipt within seven days. Checking won’t start new work.`
}

type SubmitRefusal = Exclude<WorkSubmission, { kind: "receipt" }> | undefined

// Only this specific 503 is guaranteed to occur before admission.
function indexUnavailable(cause: unknown) {
  return cause instanceof ApiError && cause.status === 503 && cause.message === "request_index_unavailable"
}

function declinedBeforeAdmission(cause: ApiError) {
  return [400, 401, 429].includes(cause.status) || indexUnavailable(cause)
}

export function refusal(cause: unknown, attempt: PendingSubmission, retry: boolean, previous?: WorkSubmission): SubmitRefusal {
  if (!(cause instanceof ApiError)) return attempt
  const { conversation, key, startedAt } = attempt
  if (cause.status === 409 && cause.message === "idempotency_conflict") {
    return { kind: "conflict", conversation, key, startedAt }
  }
  if (cause.status === 410) {
    const kind = cause.message === "submission_key_missing" ? "missing" : "expired"
    return { kind, conversation, key, startedAt }
  }
  if (!retry && declinedBeforeAdmission(cause)) {
    return previous?.kind === "receipt" ? undefined : previous
  }
  return attempt
}

function admissionError(cause: unknown, replacing: boolean) {
  if (indexUnavailable(cause)) return replacing
    ? "New request not sent. Check the earlier request before sending again."
    : "Request not sent. Recent requests are unavailable. Try again later."
  return replacing ? "The new request was refused. Check the previous request before sending again." : errorMessage(cause)
}

function submitError(cause: unknown, next: SubmitRefusal, lookup: boolean, previous?: WorkSubmission): string {
  if (!next) return admissionError(cause, false)
  if (next === previous && !lookup) return admissionError(cause, true)
  if (next.kind !== "pending") {
    document.getElementById("workspace-prompt")?.focus()
    return ""
  }
  if (cause instanceof ApiError) {
    if (cause.message === "admission_in_progress") return "The request is still being admitted. Check its receipt again shortly."
    if (cause.status === 403) return "Access denied. Check your account and agent."
  }
  return lookup ? "Couldn’t check the receipt. Try again when the connection is available." : ""
}

function WorkSubmitActions({
  recovering, pending, bindingSaving, notice, sendNew,
}: { recovering: WorkSubmission | undefined; pending: boolean; bindingSaving: boolean; notice: string; sendNew(): void }) {
  return <>
    {recovering && <p className="connection-note">Sending as new could start duplicate work.</p>}
    <div className="work-actions">
      {(!recovering || submissionCanReplay(recovering)) && (
        <Button type="submit" isDisabled={bindingSaving} pending={pending} pendingLabel={recovering ? "Checking…" : "Sending…"}>{recovering ? "Check receipt" : "Send request"}</Button>
      )}
      {recovering && <Button type="button" variant="outline" isDisabled={pending || bindingSaving} onPress={sendNew}>Send as new</Button>}
      {notice && <span role="status">{notice}</span>}
    </div>
  </>
}

function otherComposer(submission: WorkSubmission | undefined, chat: boolean) {
  if (submission?.kind !== "pending" || !!submission.chat === chat) return
  const target = chat ? "/workspace/" : "/chat/"
  return <p role="status">A previous request needs review.{" "}
    <a href={target + "?" + new URLSearchParams({ conversation: submission.conversation })}>Recover in {chat ? "Work" : "Chat"} →</a></p>
}

function useComposerOwner(conversation: string, token: string) {
  const expected = activeScope(conversation)
  const mounted = useRef(false)
  /**
   * @effect Ignore replies belonging to an earlier composer.
   * @effect-deps none
   * @effect-side-effects Invalidate this view on a conversation or session change.
   * @effect-why-not-loader A submission can finish after the panel closes.
   */
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  return () => mounted.current && (Boolean(token) || (expected && expected === activeScope(conversation)))
}

function recoveryEntry(operation: string | null, submission?: WorkSubmission) {
  return operation !== "send" && submission && submission.kind !== "receipt" ? submission : undefined
}

function confirmNewRequest(asNew: boolean) {
  return !asNew || window.confirm("The previous request may already be running. Sending as new could start duplicate work. Continue?")
}

function useWorkSubmission({ token, conversation, scope, submission, bindingSaving, onSubmissions, onAccepted, chat }: ComposerProps) {
  const [draft, setDraft] = useState("")
  const [details, setDetails] = useState<WorkOrderDetails>({})
  const [operation, setOperation] = useState<"send" | "lookup" | null>(null)
  const pending = operation !== null
  const [notice, setNotice] = useState("")
  const [error, setError] = useState("")
  const sending = useRef(false)
  const recovering = recoveryEntry(operation, submission)
  const limited = temporaryRecovery(scope, conversation)
  const currentOwner = useComposerOwner(conversation, token)

  const save = (current: WorkSubmission | undefined, next: WorkSubmission | undefined) =>
    onSubmissions(replaceWorkSubmission(scope, conversation, current, next))

  async function dispatch(request: WorkRequestDraft, attempt: PendingSubmission, replayOnly: boolean) {
    let result: Awaited<ReturnType<typeof submitWork>>
    try {
      result = await submitWork(token, conversation, { ...request, idempotencyKey: attempt.key, replayOnly })
    } catch (cause) {
      if (!currentOwner()) return
      const next = refusal(cause, attempt, replayOnly, submission)
      save(attempt, next)
      setError(submitError(cause, next, replayOnly, submission))
      return
    }
    if (!currentOwner()) return
    // A superseded request must not clear the newer draft or select its own turn.
    save(attempt, { kind: "receipt", conversation, key: attempt.key, startedAt: attempt.startedAt, turnID: result.turnID })
    chat?.onDirty(false)
    setDraft("")
    setDetails({})
    setNotice(result.unconfirmed ? "Request recorded. Dispatch is unconfirmed. Check the selected turn." : "Request accepted.")
    onAccepted(result.turnID, request.text)
  }

  async function send(asNew: boolean) {
    if (sending.current || bindingSaving) return
    const { request, problem } = normalizeWorkRequest(draft, chat ? { retainGoal: true } : details)
    if (!request) {
      setError(problem)
      document.getElementById("workspace-prompt")?.focus()
      return
    }
    if (!confirmNewRequest(asNew)) return
    sending.current = true
    setOperation(!asNew && recovering ? "lookup" : "send")
    setNotice("")
    setError("")
    try {
      // Fingerprinting is asynchronous. A different tab may change the session
      // before the actual write has captured its expected agent and session.
      await trackWrite(async () => {
        const attempt = await prepareSubmission(conversation, submission, request, asNew)
        if (!currentOwner()) throw new Error("Your workspace changed. Check your agent before sending.")
        save(submission, attempt)
        await dispatch(request, attempt, !asNew && submission?.kind === "pending")
      })
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      sending.current = false
      setOperation(null)
    }
  }

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    void send(false)
  }

  return { draft, setDraft, details, setDetails, pending, recovering, limited, notice, error, setError, send, submit }
}

export function WorkComposer(props: ComposerProps) {
  const { promptRef, bindingSaving, onActivity, chat } = props
  const { draft, setDraft, details, setDetails, pending, recovering, limited, notice, error, setError, send, submit } = useWorkSubmission(props)
  const redirect = otherComposer(recovering, Boolean(chat))
  if (redirect) return <>{redirect}{chat?.controls}</>
  const warning = limited ? "Keep this page open. This tab can’t save recovery details for reload." : undefined
  const recovery = recovering && <>{recoveryInstructions(recovering)}
    <LocalRequestReference scope={props.scope} item={recovering} />
  </>
  if (chat) return (
    <ChatInput draft={draft} change={value => { setDraft(value); setError(""); chat.onDirty(!!value) }}
      locked={bindingSaving} pending={pending} controls={chat.controls} queued={chat.queued} error={error} notice={notice}
      prompt={promptRef} submit={submit} recovering={recovery} onActivity={onActivity} warning={warning}
      canRetry={!!recovering && submissionCanReplay(recovering)} sendNew={() => void send(true)} />
  )
  return (
    <form className="work-composer" onSubmit={submit}>
      {warning && <p className="connection-note" role="status">{warning}</p>}
      {recovering && <p id="work-submit-recovery" className="connection-note" role="status">{recovery}{" "}
        <a href="#work-recent-turns" onClick={onActivity}>View recent activity</a></p>}
      <WorkRequestFields request={draft} details={details} pending={pending} recovering={Boolean(recovering)} promptRef={promptRef}
        onRequest={(value) => { setDraft(value); setError("") }}
        onDetail={(field, value) => { setDetails((current) => ({ ...current, [field]: value })); setError("") }} />
      <WorkSubmitActions recovering={recovering} pending={pending} bindingSaving={bindingSaving} notice={notice} sendNew={() => void send(true)} />
      <FieldError className="field-error">{error}</FieldError>
    </form>
  )
}
