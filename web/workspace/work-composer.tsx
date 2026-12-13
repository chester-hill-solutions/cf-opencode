import { useRef, useState, type FormEvent, type ReactNode, type Ref } from "react"
import { Button, FieldError } from "@aboiteau/ui"
import type { WorkOrderDetails } from "../../src/work-order"
import { ChatInput } from "../chat/composer"
import { ApiError } from "../shared/api"
import { scopeKey, trackWrite } from "../shared/agent-scope"
import { sessionSnapshot } from "../shared/session"
import { errorMessage, submitWork } from "./work-data"
import { normalizeWorkRequest, WorkRequestFields, type WorkRequestDraft } from "./work-order-fields"
import {
  replaceWorkSubmission, submissionCanReplay, workPromptFingerprint, type PendingSubmission, type WorkSubmission,
} from "./work-submissions"

interface ComposerProps {
  token: string
  conversation: string
  scope: string | null
  submission: WorkSubmission | undefined
  promptRef: Ref<HTMLTextAreaElement>
  bindingSaving: boolean
  onSubmissions(entries: WorkSubmission[]): void
  onAccepted(turnID: string, text: string): void
  chat?: { onDirty(value: boolean): void; queued: boolean; controls?: ReactNode }
}

function activeScope() {
  const current = sessionSnapshot()
  return current.status === "signed-in" ? scopeKey(current.session) : null
}

async function prepareSubmission(
  conversation: string, submission: WorkSubmission | undefined, { text, workOrder }: WorkRequestDraft, asNew: boolean,
): Promise<PendingSubmission> {
  if (!asNew && submission && submission.kind !== "receipt") {
    if (!submissionCanReplay(submission)) throw new Error("This request can no longer be retried.")
    if (await workPromptFingerprint(submission.key, text, workOrder) !== submission.fingerprint) {
      throw new Error("Enter the same request text and any work order details to retry.")
    }
    if (!submissionCanReplay(submission)) throw new Error("The retry window has expired.")
    return submission
  }
  const key = crypto.randomUUID()
  const fingerprint = await workPromptFingerprint(key, text, workOrder)
  return { kind: "pending", conversation, key, fingerprint, startedAt: Date.now(),
    ...workOrder && "retainGoal" in workOrder ? { chat: true } : {} }
}

function recoveryInstructions(submission: WorkSubmission): string {
  if (submission.kind === "conflict") {
    return "The saved request key belongs to different input. Check recent turns."
  }
  if (submission.kind === "missing") return "Couldn’t verify the previous request. It may already be in Recent turns."
  if (!submissionCanReplay(submission)) {
    return "This request’s retry window has expired. Check recent turns."
  }
  return "The previous request may have been accepted. For seven days after sending, you can enter the same text and work order details to look up its receipt."
}

type SubmitRefusal = Exclude<WorkSubmission, { kind: "receipt" }> | undefined

function refusal(cause: unknown, attempt: PendingSubmission, retry: boolean): SubmitRefusal {
  if (!(cause instanceof ApiError)) return attempt
  const { conversation, key, startedAt } = attempt
  if (cause.status === 409 && cause.message === "idempotency_conflict") {
    return { kind: "conflict", conversation, key, startedAt }
  }
  if (cause.status === 410 && cause.message === "submission_key_missing") return { kind: "missing", conversation, key, startedAt }
  if (cause.status === 410) return { kind: "expired", conversation, key, startedAt }
  return !retry && [400, 401, 429].includes(cause.status) ? undefined : attempt
}

function submitError(cause: unknown, next: SubmitRefusal): string {
  if (next && next.kind !== "pending") {
    document.getElementById("workspace-prompt")?.focus()
    return ""
  }
  if (cause instanceof ApiError && cause.message === "admission_in_progress") {
    return "The request is still being admitted. Retry with the same request details to check it."
  }
  return next
    ? `${errorMessage(cause)} Retry with the same request details to check the previous request.`
    : errorMessage(cause)
}

function WorkSubmitActions({
  recovering, pending, bindingSaving, notice, sendNew,
}: { recovering: WorkSubmission | undefined; pending: boolean; bindingSaving: boolean; notice: string; sendNew(): void }) {
  return <>
    {recovering && <p className="connection-note">Sending as new can create another turn. This tab will track the new request.</p>}
    <div className="work-actions">
      {(!recovering || submissionCanReplay(recovering)) && (
        <Button type="submit" isDisabled={bindingSaving} pending={pending} pendingLabel="Sending…">{recovering ? "Retry request" : "Send request"}</Button>
      )}
      {recovering && <Button type="button" variant="outline" isDisabled={pending || bindingSaving} onPress={sendNew}>Send as new request</Button>}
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

function chatRecovery(submission: WorkSubmission | undefined) {
  if (!submission) return
  if (submissionCanReplay(submission)) return "For seven days after sending, retry the same message to check its receipt without sending twice."
  return recoveryInstructions(submission)
}

export function WorkComposer({ token, conversation, scope, submission, promptRef, bindingSaving, onSubmissions, onAccepted, chat }: ComposerProps) {
  const [draft, setDraft] = useState("")
  const [details, setDetails] = useState<WorkOrderDetails>({})
  const [pending, setPending] = useState(false)
  const [notice, setNotice] = useState("")
  const [error, setError] = useState("")
  const sending = useRef(false)
  const recovering = submission && submission.kind !== "receipt" ? submission : undefined

  const save = (current: WorkSubmission | undefined, next: WorkSubmission | undefined) =>
    onSubmissions(replaceWorkSubmission(scope, conversation, current, next))

  async function dispatch(request: WorkRequestDraft, attempt: PendingSubmission, replayOnly: boolean) {
    let result: Awaited<ReturnType<typeof submitWork>>
    try {
      result = await submitWork(token, conversation, { ...request, idempotencyKey: attempt.key, replayOnly })
    } catch (cause) {
      const next = refusal(cause, attempt, replayOnly)
      if (next !== attempt) save(attempt, next)
      setError(submitError(cause, next))
      return
    }
    chat?.onDirty(false)
    setDraft("")
    setDetails({})
    setNotice(result.unconfirmed ? "Request recorded. Dispatch is unconfirmed. Check the selected turn." : "Request accepted.")
    try {
      save(attempt, { kind: "receipt", conversation, key: attempt.key, startedAt: attempt.startedAt, turnID: result.turnID })
    } finally {
      onAccepted(result.turnID, request.text)
    }
  }

  async function send(asNew: boolean) {
    if (sending.current || bindingSaving) return
    const { request, problem } = normalizeWorkRequest(draft, chat ? { retainGoal: true } : details)
    if (!request) {
      setError(problem)
      document.getElementById("workspace-prompt")?.focus()
      return
    }
    sending.current = true
    setPending(true)
    setNotice("")
    setError("")
    try {
      // Fingerprinting is asynchronous. A different tab may change the session
      // before the actual write has captured its expected agent and session.
      await trackWrite(async () => {
        const expected = activeScope()
        const attempt = await prepareSubmission(conversation, submission, request, asNew)
        if (!token && (!expected || expected !== activeScope())) throw new Error("Your workspace changed. Check your agent before sending.")
        save(submission, attempt)
        await dispatch(request, attempt, !asNew && submission?.kind === "pending")
      })
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      sending.current = false
      setPending(false)
    }
  }

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    void send(false)
  }

  const redirect = otherComposer(recovering, Boolean(chat))
  if (redirect) return <>{redirect}{chat?.controls}</>
  if (chat) return (
    <ChatInput draft={draft} change={value => { setDraft(value); setError(""); chat.onDirty(!!value) }}
      locked={bindingSaving} pending={pending} controls={chat.controls} queued={chat.queued} error={error} notice={notice}
      prompt={promptRef} submit={submit} recovering={chatRecovery(recovering)}
      canRetry={!!recovering && submissionCanReplay(recovering)} sendNew={() => void send(true)} />
  )
  return (
    <form className="work-composer" onSubmit={submit}>
      {recovering && <p id="work-submit-recovery" className="connection-note" aria-live="polite">{recoveryInstructions(recovering)}</p>}
      <WorkRequestFields request={draft} details={details} pending={pending} recovering={Boolean(recovering)} promptRef={promptRef}
        onRequest={(value) => { setDraft(value); setError("") }}
        onDetail={(field, value) => { setDetails((current) => ({ ...current, [field]: value })); setError("") }} />
      <WorkSubmitActions recovering={recovering} pending={pending} bindingSaving={bindingSaving} notice={notice} sendNew={() => void send(true)} />
      <FieldError className="field-error">{error}</FieldError>
    </form>
  )
}
