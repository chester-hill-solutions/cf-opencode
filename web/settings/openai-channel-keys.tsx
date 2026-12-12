import { useRef, useState } from "react"
import { Button, Field, FieldLabel, Input, Status } from "@aboiteau/ui"
import type { KeyList, KeyView, Mode } from "./openai-channel-api"

const labels = { model: "Model only", agent: "Agent access" }
const when = (time: number) => new Date(time).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" })

function RequestExample({ alias, kind }: { alias: string; kind: "chat" | "responses" }) {
  const [feedback, setFeedback] = useState("")
  const snippet = useRef<HTMLPreElement>(null)
  const chat = kind === "chat"
  const body = chat
    ? { model: alias, messages: [{ role: "user", content: "Hello" }] }
    : { model: alias, input: "Hello", store: false }
  const json = JSON.stringify(body, null, 2)
  async function copyExample() {
    try {
      await navigator.clipboard.writeText(json)
      setFeedback(chat ? "Chat example copied." : "Responses example copied.")
    } catch {
      if (snippet.current) {
        snippet.current.focus()
        document.getSelection()?.selectAllChildren(snippet.current)
      }
      setFeedback("Copy the JSON below manually.")
    }
  }
  return (
    <>
      <div className="channel-actions">
        <strong>{chat ? "POST /v1/chat/completions" : "POST /v1/responses"}</strong>
        <Button type="button" size="sm" variant="outline" onPress={() => void copyExample()}>
          {chat ? "Copy chat example" : "Copy responses example"}
        </Button>
      </div>
      {feedback && <p role="status">{feedback}</p>}
      <pre tabIndex={-1} ref={snippet}>{json}</pre>
    </>
  )
}

export function Connection({ aliases, enabled }: Pick<KeyList, "aliases" | "enabled">) {
  const address = typeof location === "undefined" ? "/v1" : location.origin + "/v1"
  return (
    <details className="channel-examples">
      <summary>Connect an OpenAI-compatible client</summary>
      <p>Use this base URL, select the model ID for the key’s mode and put the key in your client’s secret store.</p>
      <dl>
        <dt>Base URL</dt><dd><code>{address}</code></dd>
        {enabled.model && <><dt>Model only</dt><dd><code>{aliases.model}</code></dd></>}
        {enabled.agent && <><dt>Agent access</dt><dd><code>{aliases.agent}</code></dd></>}
      </dl>
      <p>Match the example’s model ID to your key. Your client supplies authentication.</p>
      <RequestExample alias={enabled.model ? aliases.model : aliases.agent} kind="chat" />
      <RequestExample alias={enabled.agent ? aliases.agent : aliases.model} kind="responses" />
      <p>Responses are retrievable for up to 24 hours by default. Setting <code>store</code> to <code>false</code> disables retrieval. A private copy of each reply remains for retries for up to 24 hours.</p>
    </details>
  )
}

export function NewSecret({ secret, name, mode, alias, close }: {
  secret: string
  name: string
  mode: Mode
  alias: string
  close(): void
}) {
  const [visible, setVisible] = useState(false)
  const [message, setMessage] = useState("")
  async function copy() {
    try {
      await navigator.clipboard.writeText(secret)
      setMessage("API key copied.")
    } catch {
      setVisible(true)
      setMessage("Copy the API key manually from the field above.")
    }
  }
  return (
    <div className="channel-secret">
      <h4 role="status">API key created · {name}</h4>
      <p>{labels[mode]} · <code>{alias}</code></p>
      <p>Save this key in a secret store before closing. You won’t see it again. Revoke it if it’s lost or shared.</p>
      {visible && <Field>
        <FieldLabel htmlFor="channel-secret">API key</FieldLabel>
        <Input id="channel-secret" readOnly autoComplete="off" spellCheck={false} value={secret}
          onFocus={event => event.target.select()} />
      </Field>}
      <div className="channel-actions">
        <Button size="sm" type="button" onPress={() => void copy()}>Copy API key</Button>
        <Button size="sm" type="button" variant="outline" onPress={() => setVisible(!visible)}>{visible ? "Hide key" : "Show key"}</Button>
        <Button size="sm" type="button" variant="ghost" onPress={close}>Close key</Button>
      </div>
      {message && <p role="status">{message}</p>}
    </div>
  )
}

type KeysProps = {
  keys: KeyView[]
  disabled: boolean
  selected?: string
  select(id?: string): void
  revoke(id: string): void
}

export function ActiveKeys({ keys, disabled, selected, select, revoke }: KeysProps) {
  return (
    <div>
      <h4>Active keys ({keys.length}/10)</h4>
      {!keys.length && <p>No keys for this agent.</p>}
      <ul className="channel-active">
        {keys.map(key => (
          <li key={key.id}>
            <div>
              <strong>{key.name}</strong> <Status>{labels[key.mode]}</Status>
              <p>{key.usedToday} of {key.dailyRequests} requests today (UTC)</p>
              <p>Created {when(key.createdAt)} · Expires {when(key.expiresAt)}</p>
              <code>{key.alias}</code>
            </div>
            {selected === key.id ? (
              <div className="channel-warning">
                <p>Revoke {key.name}? Clients using this key will lose access. Work already running can continue.</p>
                <div className="channel-actions">
                  <Button type="button" size="sm" variant="outline" isDisabled={disabled} onPress={() => select()}>Cancel</Button>
                  <Button type="button" size="sm" isDisabled={disabled} onPress={() => revoke(key.id)}>Revoke key</Button>
                </div>
              </div>
            ) : (
              <Button type="button" variant="outline" size="sm" aria-label={"Revoke " + key.name}
                isDisabled={disabled || !!selected} onPress={() => select(key.id)}>Revoke</Button>
            )}
          </li>
        ))}
      </ul>
    </div>
  )
}
