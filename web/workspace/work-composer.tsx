import { useRef, useState, type FormEvent, type Ref } from "react"
import { Button, Field, FieldLabel, Textarea } from "@aboiteau/ui"
import { errorMessage, submitWork } from "./work-data"

interface ComposerProps {
  token: string
  conversation: string
  promptRef: Ref<HTMLTextAreaElement>
  onAccepted(): void
}

interface Attempt {
  text: string
  key: string
}

export function WorkComposer({ token, conversation, promptRef, onAccepted }: ComposerProps) {
  const [draft, setDraft] = useState("")
  const [pending, setPending] = useState(false)
  const [notice, setNotice] = useState("")
  const [error, setError] = useState("")
  const attempt = useRef<Attempt | null>(null)
  const sending = useRef(false)

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (sending.current) return
    const text = draft.trim()
    if (!text) {
      setError("Enter a request to send.")
      return
    }
    if (attempt.current?.text !== text) attempt.current = { text, key: crypto.randomUUID() }
    sending.current = true
    setPending(true)
    setNotice("")
    setError("")
    try {
      const result = await submitWork(token, conversation, text, attempt.current.key)
      if (!result.turn?.id) throw new Error("Aboiteau returned no turn receipt.")
      attempt.current = null
      setDraft("")
      setNotice("Request accepted.")
      onAccepted()
    } catch (cause) {
      setError(`${errorMessage(cause)} Resend the same text to retry this request.`)
    } finally {
      sending.current = false
      setPending(false)
    }
  }

  return (
    <form className="work-composer" onSubmit={send}>
      <Field>
        <FieldLabel htmlFor="workspace-prompt">Request (required)</FieldLabel>
        <Textarea
          ref={promptRef}
          id="workspace-prompt"
          name="request"
          className="workspace-prompt"
          placeholder="Describe the outcome you want and how to check it."
          value={draft}
          required
          readOnly={pending}
          onChange={(event) => {
            setDraft(event.target.value)
            setError("")
          }}
        />
      </Field>
      <div className="work-actions">
        <Button type="submit" pending={pending} pendingLabel="Sending…">Send request</Button>
        <span role="status">{notice}</span>
      </div>
      <p role="alert" className="field-error">{error}</p>
    </form>
  )
}
