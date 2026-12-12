import { ArrowUp } from "lucide-react"
import { Button, Textarea } from "@aboiteau/ui"
import type { FormEvent, Ref } from "react"
import { WORK_ORDER_GOAL_LIMIT } from "../../src/work-order"

interface InputProps {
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
      {recovering && !error && <p role="status">{recovering}</p>}
      {error && <p role="alert" className="field-error">{error}</p>}
      {notice.startsWith("Request recorded") && <p role="status">{notice}</p>}
      <div className="chat-input">
        <Textarea id="workspace-prompt" ref={prompt} rows={2} required value={draft} aria-label="Message"
          aria-describedby="chat-hint" readOnly={pending} placeholder="Message your agent…"
          onChange={event => change(event.target.value)}
          onKeyDown={event => {
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return
            if (window.matchMedia("(pointer: coarse)").matches) return
            event.preventDefault()
            if (!disabled && (!recovering || canRetry)) event.currentTarget.form?.requestSubmit()
          }} />
        <div className="chat-send">
          <span className={draft.length > WORK_ORDER_GOAL_LIMIT ? "field-error" : ""}>
            {draft.length} / {WORK_ORDER_GOAL_LIMIT}
          </span>
          {recovering && <Button type="button" variant="outline" size="sm" isDisabled={disabled} onPress={replace}>Send as new</Button>}
          {(!recovering || canRetry) && <Button type="submit" isDisabled={disabled} size="sm">
            {label(props)} <ArrowUp aria-hidden="true" size={16} />
          </Button>}
        </div>
      </div>
      <p id="chat-hint">Messages are saved in Work. Keep secrets out of chat.<span> Shift + Enter for a new line.</span></p>
    </form>
  )
}
