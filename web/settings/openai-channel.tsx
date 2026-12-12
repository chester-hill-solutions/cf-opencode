import { useReducer, useRef, useState } from "react"
import { Button } from "@aboiteau/ui"
import { ApiError } from "../shared/api"
import { scopeKey } from "../shared/agent-scope"
import { useSession } from "../shared/session"
import { KeyForm } from "./openai-channel-form"
import { ActiveKeys, Connection, NewSecret } from "./openai-channel-keys"
import { keyFailure, updateKeys, type KeyList, type Mode, type Operation } from "./openai-channel-api"

type Props = { disabled: boolean; onDirtyChange(value: boolean): void }
type Panel =
  | { kind: "closed" | "denied" | "loading" }
  | { kind: "failure"; message: string }
  | { kind: "created"; list: KeyList; mode: Mode; name: string }
  | { kind: "ready"; list: KeyList; revoked?: boolean }

type Action = { type: "close" | "load" | "deny" } | { type: "fail"; message: string } | { type: "show"; panel: Panel }
function reduce(_state: Panel, action: Action): Panel {
  switch (action.type) {
    case "close": return { kind: "closed" }
    case "load": return { kind: "loading" }
    case "deny": return { kind: "denied" }
    case "fail": return { kind: "failure", message: action.message }
    case "show": return action.panel
  }
}

function KeyManager({ scope, disabled, onDirtyChange }: Props & { scope: string }) {
  const [panel, dispatch] = useReducer(reduce, { kind: "closed" })
  const lock = useRef(false)
  const secret = useRef("")
  async function request(operation: Operation) {
    if (disabled || lock.current) return
    lock.current = true
    dispatch({ type: "load" })
    try {
      const response = await updateKeys(scope, operation)
      const { list } = response
      if (operation.method === "POST" && response.secret) {
        secret.current = response.secret
        const { mode, name } = operation.body
        dispatch({ type: "show", panel: { kind: "created", list, mode, name } })
      } else {
        dispatch({ type: "show", panel: { kind: "ready", list, revoked: operation.method === "DELETE" } })
      }
    } catch (error) {
      if (error instanceof ApiError && error.status === 403) dispatch({ type: "deny" })
      else dispatch({ type: "fail", message: keyFailure(error, operation.method) })
    } finally {
      lock.current = false
      onDirtyChange(!!secret.current)
    }
  }
  function close() {
    secret.current = ""
    onDirtyChange(false)
    if (panel.kind === "created") dispatch({ type: "show", panel: { kind: "ready", list: panel.list } })
    else dispatch({ type: "close" })
  }
  const load = () => void request({ method: "GET" })
  if (panel.kind === "denied") return <p role="alert">Only a verified workspace owner can manage these API keys.</p>
  if (panel.kind === "loading") return <p role="status">Updating API keys…</p>
  if (panel.kind === "created") return <NewSecret mode={panel.mode} name={panel.name}
    secret={secret.current} alias={panel.list.aliases[panel.mode]} close={close} />
  if (panel.kind === "ready") return <Editor disabled={disabled} panel={panel} onDirtyChange={onDirtyChange}
    request={request} close={close} />
  return (
    <div>
      {panel.kind === "failure" && <p role="alert">{panel.message}</p>}
      <Button type="button" size="sm" variant="outline" isDisabled={disabled} onPress={load}>
        {panel.kind === "failure" ? "Reload keys" : "Manage API keys"}
      </Button>
    </div>
  )
}

function Access({ list }: { list: KeyList }) {
  if (!list.enabled.agent && !list.enabled.model) return <p>API access is disabled on this deployment. You can still revoke existing keys.</p>
  return <Connection aliases={list.aliases} enabled={list.enabled} />
}

function Editor({ panel, disabled, request, close, onDirtyChange }: Props & {
  panel: Extract<Panel, { kind: "ready" }>
  request(operation: Operation): void
  close(): void
}) {
  const [editing, setEditing] = useState(false)
  const [selected, setSelected] = useState<string>()
  const { list } = panel
  const expectedRevision = list.revision
  const blocked = disabled || editing || !!selected
  const enabled = Object.values(list.enabled).includes(true)
  return (
    <>
      {panel.revoked && <p role="status">API key revoked.</p>}
      <Access list={list} />
      <ActiveKeys keys={list.keys} selected={selected} disabled={disabled || editing}
        select={id => { setSelected(id); onDirtyChange(!!id) }}
        revoke={id => request({ method: "DELETE", body: { id, expectedRevision } })} />
      {enabled && (list.keys.length >= 10 ? <p>Revoke a key before creating another.</p> : (
        <KeyForm disabled={disabled || !!selected} list={list}
          mark={value => { setEditing(value); onDirtyChange(value) }}
          create={input => request({ method: "POST", body: { ...input, expectedRevision } })} />
      ))}
      {editing && <p>Finish or clear the form to reload keys or revoke access.</p>}
      <div className="channel-actions">
        <Button type="button" size="sm" variant="outline" isDisabled={blocked}
          onPress={() => request({ method: "GET" })}>Reload keys</Button>
        <Button type="button" size="sm" variant="ghost" isDisabled={blocked} onPress={close}>Close API keys</Button>
      </div>
    </>
  )
}

export function OpenAIChannel(props: Props) {
  const session = useSession()
  if (session.status !== "signed-in" || !session.session.agentScope) return null
  const scope = scopeKey(session.session)
  return (
    <div className="openai-channel">
      <div>
        <h3>OpenAI-compatible API</h3>
        <p>Connect another coding client to this agent. Create a separate key for each client so you can revoke access individually.</p>
      </div>
      <KeyManager key={scope} scope={scope} {...props} />
    </div>
  )
}
