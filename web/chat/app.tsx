import { ObjectivePanel } from "../objective/panel"
import { useCallback, useEffect, useRef, useState } from "react"
import { ChevronDown, History, MessageSquare, Plus, RefreshCw, X } from "lucide-react"
import { Button } from "@aboiteau/ui"
import { agentKeyPrefix, conversationKey, type AgentRef } from "../../src/tenancy"
import { activeAgent } from "../shared/agent-scope"
import { AgentSwitcher } from "../shared/agent-switcher"
import { usePendingWorkRequests, useSession } from "../shared/session"
import { conversationLink } from "../shared/work-link"
import type { Conversation, Overview } from "../workspace/data"
import type { WorkSubmission } from "../workspace/work-submissions"
import { ChatThread } from "./thread"

interface Choice { key: string; fresh: boolean }
interface Props {
  agent: AgentRef
  overview: Overview | null
  selection: Choice | null
  select(choice: Choice): void
  recovery: { scope: string | null; entries: WorkSubmission[] }
  onSubmissions(entries: WorkSubmission[]): void
  onAccepted(key: string): void
  blocked: boolean
  foreign: boolean
  reload(): void
}

const freshChat = (agent: AgentRef) => ({ key: conversationKey(agent, "work-" + crypto.randomUUID()), fresh: true })
const locationFor = (conversation: string) => "/chat/?" + new URLSearchParams({ conversation })

export function chatHistory(rows: Conversation[], pending: WorkSubmission[], agent: AgentRef) {
  const prefix = agentKeyPrefix(agent) + "work-"
  const listed = rows.filter(row => row.key.startsWith(prefix))
  const keys = new Set(listed.map(row => row.key))
  const missing = pending.filter(row => !keys.has(row.conversation) && row.conversation.startsWith(prefix))
    .map(row => ({ key: row.conversation, lastSeenAt: row.startedAt }))
  return [...missing, ...listed]
}

function chatLabel(item: Conversation, preview?: string) {
  if (item.branch) return item.branch.workingBranch
  if (preview) return preview
  return "Conversation · " + item.key.split(":work-").pop()?.slice(0, 7)
}

interface HistoryProps {
  rows: Conversation[]
  selected: string
  titles: Record<string, string>
  disabled: boolean
  pending: WorkSubmission[]
  select(next: Choice): void
}

function HistoryList({ rows, selected, disabled, titles, pending, select }: HistoryProps) {
  const unresolved = new Set(pending.filter(item => item.kind !== "receipt").map(item => item.conversation))
  return (
    <ul className="chat-history">
      {rows.map(row => (
        <li key={row.key}>
          <Button type="button" variant="ghost" isDisabled={disabled} aria-current={selected === row.key ? "page" : undefined}
            onPress={() => select({ key: row.key, fresh: false })}>
            <MessageSquare size={16} aria-hidden="true" />
            <span>
              <strong>{chatLabel(row, titles[row.key])}</strong>
              <small>{unresolved.has(row.key) ? "Check previous request" : new Date(row.lastSeenAt).toLocaleString(undefined,
                { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</small>
            </span>
          </Button>
        </li>
      ))}
      {!rows.length && <li className="chat-muted">Chats you start here and browser conversations from Work will appear here.</li>}
    </ul>
  )
}

function AgentMenu({ name, dirty, changing }: { name: string; dirty: boolean; changing(value: boolean): void }) {
  const menu = useRef<HTMLDetailsElement>(null)
  /**
   * @effect Dismiss the agent popover from outside or via Escape.
   * @effect-deps none
   * @effect-side-effects Remove both document listeners when the chat closes.
   * @effect-why-not-loader The native details control owns its open state.
   */
  useEffect(() => {
    function outside(event: PointerEvent) {
      if (menu.current?.open && !menu.current.contains(event.target as Node)) menu.current.open = false
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || !menu.current?.open) return
      menu.current.open = false
      menu.current.querySelector("summary")?.focus()
    }
    document.addEventListener("pointerdown", outside)
    document.addEventListener("keydown", escape)
    return () => {
      document.removeEventListener("pointerdown", outside)
      document.removeEventListener("keydown", escape)
    }
  }, [])
  return (
    <details className="chat-agent" ref={menu}>
      <summary><span>{name}</span><ChevronDown size={16} aria-hidden="true" /></summary>
      <AgentSwitcher dirty={dirty} confirmDiscard="Switch agents and discard the unsent message?" onPendingChange={changing} />
    </details>
  )
}

function setAddress(key: string) {
  window.history.replaceState(window.history.state, "", locationFor(key))
}

function ChatContent({ props, name, rows }: { props: Props; name: string; rows: Conversation[] }) {
  const [initial] = useState(() => freshChat(props.agent))
  const choice = props.selection ?? initial
  const [titles, setTitles] = useState<Record<string, string>>({})
  const [drawer, setDrawer] = useState(false)
  const [switching, setSwitching] = useState(false)
  const [unsent, setUnsent] = useState(false)
  const busy = usePendingWorkRequests()
  const disabled = busy || switching || props.blocked
  const eligible = choice.key.startsWith(agentKeyPrefix(props.agent) + "work-")
  function select(next: Choice) {
    if (disabled) return
    if (choice.key !== next.key && unsent && !window.confirm("Discard this unsent message?")) return
    setDrawer(false)
    if (choice.key === next.key) return
    setUnsent(false)
    setAddress(next.key)
    props.select(next)
  }
  function accepted() {
    setAddress(choice.key)
    props.select({ key: choice.key, fresh: false })
    props.onAccepted(choice.key)
  }
  const remember = useCallback((text: string) => {
    const title = text.trim().replace(/\s+/g, " ").slice(0, 80)
    setTitles(previous => previous[choice.key] === title ? previous : { ...previous, [choice.key]: title })
  }, [choice.key])
  const create = () => select(freshChat(props.agent))
  return (
    <div className="chat-layout" data-history={drawer}>
      <aside aria-label="Conversation history" id="chat-history" inert={switching}>
        <div className="chat-history-actions">
          <Button type="button" isDisabled={disabled} onPress={create}><Plus size={17} aria-hidden="true" />New chat</Button>
          <Button variant="ghost" type="button" aria-label="Refresh history" isDisabled={disabled} onPress={() => props.reload()}>
            <RefreshCw size={16} aria-hidden="true" />
          </Button>
          <Button className="chat-mobile" variant="outline" aria-label="Close history" onPress={() => setDrawer(false)}>
            <X size={16} aria-hidden="true" />
          </Button>
        </div>
        <h2>Recent conversations</h2>
        <HistoryList rows={chatHistory(rows, props.recovery.entries, props.agent)} selected={choice.key}
          pending={props.recovery.entries} disabled={disabled} select={select} titles={titles} />
        <div className="objective-entry">
          <ObjectivePanel />
          <a href="/workspace/">All conversations in Work →</a>
        </div>
      </aside>
      <section className="chat-room" aria-label="Chat">
        <div className="chat-toolbar">
          <Button type="button" variant="ghost" className="chat-mobile" aria-controls="chat-history" aria-label="Open history"
            onPress={() => setDrawer(true)}><History size={19} aria-hidden="true" /></Button>
          <AgentMenu name={name} dirty={unsent} changing={setSwitching} />
          <a href={conversationLink(choice.key)} target="_blank" rel="noopener noreferrer">Open in Work ↗</a>
          <Button className="chat-mobile" variant="outline" aria-label="New chat" isDisabled={disabled} onPress={create}>
            <Plus size={18} aria-hidden="true" />
          </Button>
        </div>
        {eligible ? <ChatThread key={choice.key} conversation={choice.key} fresh={choice.fresh} name={name}
          locked={switching} scope={props.recovery.scope} remember={remember} onDirty={setUnsent}
          submission={props.recovery.entries.find(entry => entry.conversation === choice.key)}
          onAccepted={accepted} onSubmissions={props.onSubmissions} /> : (
          <p className="chat-muted">This conversation uses another channel. Open it in Work to continue.</p>
        )}
      </section>
    </div>
  )
}

export function ChatWorkspace(props: Props) {
  const session = useSession()
  if (session.status !== "signed-in") return null
  if (!props.overview) return <p role="status">Loading conversations…</p>
  const { conversations } = props.overview
  if (props.foreign || conversations.kind === "error") return (
    <section className="chat-access">
      <h1>Chat</h1>
      <p role="alert">{conversations.kind === "error" ? conversations.message : "This conversation belongs to another agent."}</p>
      <AgentSwitcher />
      {props.foreign ? <a href="/chat/">Start a chat here</a>
        : <Button isDisabled={props.blocked} onPress={() => props.reload()}>Reconnect</Button>}
    </section>
  )
  return <ChatContent props={props} name={activeAgent(session.session)?.name || "Your agent"} rows={conversations.data} />
}
