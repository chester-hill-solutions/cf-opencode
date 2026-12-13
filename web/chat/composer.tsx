import { ArrowUp } from "lucide-react"
import {
  Alert, AlertDescription, InputGroup, InputGroupAddon, InputGroupButton, InputGroupText, InputGroupTextarea, Kbd,
} from "@aboiteau/ui"
import type { FormEvent, ReactNode, Ref } from "react"
import { WORK_ORDER_GOAL_LIMIT } from "../../src/work-order"

interface InputProps {
  controls?: ReactNode
  draft: string
  change(value: string): void
  locked: boolean
  pending: boolean
  queued: boolean
  prompt: Ref<HTMLTextAreaElement>
  submit(event: FormEvent<HTMLFormElement>): void
  recovering?: string
  canRetry: boolean
  sendNew(): void
  error: string
  notice: string
}

function label({ pending, recovering, queued }: InputProps) {
  if (pending) return "Sending…"
  if (recovering) return "Retry request"
  return queued ? "Queue message" : "Send message"
}

function cannotSend({ pending, locked, draft }: InputProps) {
  return pending || locked || !draft.trim() || draft.length > WORK_ORDER_GOAL_LIMIT
}

export function ChatInput(props: InputProps) {
  const { draft, prompt, change, pending, recovering, canRetry, submit, error, notice } = props
  const disabled = cannotSend(props)
  function replace() {
    if (window.confirm("The previous message may already be running. Send this as a separate request?")) props.sendNew()
  }
  return (
    <form className="chat-composer" onSubmit={submit}>
      {recovering && !error && <Alert variant="warning" role="status"><AlertDescription>{recovering}</AlertDescription></Alert>}
      {error && <Alert variant="destructive" role="alert"><AlertDescription>{error}</AlertDescription></Alert>}
      {notice.startsWith("Request recorded") && <p role="status">{notice}</p>}
      <InputGroup className="chat-input" aria-label="Compose message">
        <InputGroupTextarea id="workspace-prompt" ref={prompt} rows={2} required value={draft} aria-label="Message"
          aria-describedby="chat-hint" aria-invalid={draft.length > WORK_ORDER_GOAL_LIMIT} readOnly={pending} placeholder="Message your agent…"
          onChange={event => change(event.target.value)}
          onKeyDown={event => {
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return
            if (window.matchMedia("(pointer: coarse)").matches) return
            event.preventDefault()
            if (!disabled && (!recovering || canRetry)) event.currentTarget.form?.requestSubmit()
          }} />
        <InputGroupAddon align="block-end" className="chat-send">
          <InputGroupText className={draft.length > WORK_ORDER_GOAL_LIMIT ? "field-error" : ""}>
            {draft.length} / {WORK_ORDER_GOAL_LIMIT}
          </InputGroupText>
          {props.controls}
          {recovering && <InputGroupButton type="button" variant="outline" size="sm" isDisabled={disabled} onPress={replace}>Send as new</InputGroupButton>}
          {(!recovering || canRetry) && <InputGroupButton type="submit" variant="default" isDisabled={disabled} size="sm" pending={pending} pendingLabel="Sending…">
            {label(props)} <ArrowUp aria-hidden="true" size={16} />
          </InputGroupButton>}
        </InputGroupAddon>
      </InputGroup>
      <p id="chat-hint">Messages are saved in Work. Keep secrets out of chat.<span> <Kbd>Shift</Kbd> + <Kbd>Enter</Kbd> for a new line.</span></p>
    </form>
  )
}
