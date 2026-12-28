import { ObjectivePanel } from "../objective/panel"
import { useCallback, useState } from "react"
import { ChevronDown, MessageSquare, Plus, RefreshCw } from "lucide-react"
import {
  Alert, AlertDescription, Button, Empty, EmptyDescription, LinkButton, Popover, PopoverTrigger,
  Sidebar, SidebarContent, SidebarFooter, SidebarHeader, SidebarMenu, SidebarMenuButton, SidebarMenuItem,
  SidebarProvider, SidebarTrigger, Spinner, Toolbar, Typography, useSidebar,
} from "@aboiteau/ui"
import type { AgentRef } from "../../src/tenancy"
import { agentKeyPrefix, conversationKey } from "../shared/contracts/tenancy"
import { activeAgent } from "../shared/agent-scope"
import { AgentSwitcher } from "../shared/agent-switcher"
import { usePendingWorkRequests, useSession } from "../shared/session"
import { conversationLink } from "../shared/work-link"
import type { Conversation, Overview } from "../workspace/data"
import { RecentRequestsButton } from "../workspace/recent-requests"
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
  if (!rows.length) return (
    <Empty className="p-3"><EmptyDescription>Chats you start here and browser conversations from Work will appear here.</EmptyDescription></Empty>
  )
  return (
    <SidebarMenu className="chat-history">
      {rows.map(row => (
        <SidebarMenuItem key={row.key}>
          <SidebarMenuButton type="button" isDisabled={disabled} isActive={selected === row.key} aria-current={selected === row.key ? "page" : undefined}
            onPress={() => select({ key: row.key, fresh: false })}>
            <MessageSquare size={16} aria-hidden="true" />
            <span>
              <strong>{chatLabel(row, titles[row.key])}</strong>
              <small>{unresolved.has(row.key) ? "Check previous request" : new Date(row.lastSeenAt).toLocaleString(undefined,
                { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</small>
            </span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      ))}
    </SidebarMenu>
  )
}

function AgentMenu({ name, dirty, switching, changing }: {
  name: string; dirty: boolean; switching: boolean; changing(value: boolean): void
}) {
  const [open, setOpen] = useState(false)
  return (
    <PopoverTrigger isOpen={open} onOpenChange={next => { if (!switching) setOpen(next) }}>
      <Button type="button" className="chat-agent" variant="ghost" aria-label={"Current agent: " + name}>
        <span>{name}</span><ChevronDown size={16} aria-hidden="true" />
      </Button>
      <Popover className="chat-agent-menu" placement="bottom start" aria-label="Choose workspace and agent">
        <AgentSwitcher dirty={dirty} confirmDiscard="Switch agents and discard the unsent message?" onPendingChange={changing} />
      </Popover>
    </PopoverTrigger>
  )
}

function setAddress(key: string) {
  window.history.replaceState(window.history.state, "", locationFor(key))
}

function OpenInWork({ conversation, submission }: { conversation: string; submission?: WorkSubmission }) {
  if (submission && submission.kind !== "receipt") return null
  return <LinkButton variant="link" href={conversationLink(conversation)} target="_blank" rel="noopener noreferrer">Open in Work ↗</LinkButton>
}

function ChatContent({ props, name, rows }: { props: Props; name: string; rows: Conversation[] }) {
  const [initial] = useState(() => freshChat(props.agent))
  const choice = props.selection ?? initial
  const submission = props.recovery.entries.find(entry => entry.conversation === choice.key)
  const [titles, setTitles] = useState<Record<string, string>>({})
  const { isMobile, open, setOpenMobile } = useSidebar()
  const [switching, setSwitching] = useState(false)
  const [unsent, setUnsent] = useState(false)
  const busy = usePendingWorkRequests()
  const disabled = busy || switching || props.blocked
  const eligible = choice.key.startsWith(agentKeyPrefix(props.agent) + "work-")
  function select(next: Choice) {
    if (disabled) return
    if (choice.key !== next.key && unsent && !window.confirm("Discard this unsent message?")) return
    setOpenMobile(false)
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
    <>
      <Sidebar>
        <nav aria-label="Conversation history" className="chat-list" inert={switching || (!isMobile && !open)}>
          <SidebarHeader>
            <div className="chat-history-actions">
              <Button type="button" isDisabled={disabled} onPress={create}><Plus size={17} aria-hidden="true" />New chat</Button>
              <Button variant="ghost" type="button" aria-label="Refresh history" isDisabled={disabled} onPress={() => props.reload()}>
                <RefreshCw size={16} aria-hidden="true" />
              </Button>
            </div>
            <RecentRequestsButton recovery={props.recovery} conversation={choice.key} />
            <Typography as="h2" variant="caption" className="mt-4 font-semibold">Recent conversations</Typography>
          </SidebarHeader>
          <SidebarContent>
            <HistoryList rows={chatHistory(rows, props.recovery.entries, props.agent)} selected={choice.key}
              pending={props.recovery.entries} disabled={disabled} select={select} titles={titles} />
          </SidebarContent>
          <SidebarFooter className="objective-entry">
            <ObjectivePanel />
            <LinkButton variant="link" href="/workspace/">All conversations in Work →</LinkButton>
          </SidebarFooter>
        </nav>
      </Sidebar>
      <section className="chat-room" aria-label="Chat">
        <Toolbar className="chat-toolbar" aria-label="Conversation" actions={<>
          <OpenInWork conversation={choice.key} submission={submission} />
          {isMobile && <Button variant="outline" aria-label="New chat" isDisabled={disabled} onPress={create}>
            <Plus size={18} aria-hidden="true" />
          </Button>}
        </>}>
          <SidebarTrigger aria-label={isMobile ? "Open history" : "Toggle history"} aria-expanded={isMobile ? undefined : open} />
          <AgentMenu name={name} dirty={unsent} switching={switching} changing={setSwitching} />
        </Toolbar>
        {eligible ? <ChatThread key={choice.key} conversation={choice.key} fresh={choice.fresh} name={name}
          locked={switching} scope={props.recovery.scope} remember={remember} onDirty={setUnsent}
          submission={submission}
          onAccepted={accepted} onSubmissions={props.onSubmissions} /> : (
          <p className="chat-muted">This conversation uses another channel. Open it in Work to continue.</p>
        )}
      </section>
    </>
  )
}

export function ChatWorkspace(props: Props) {
  const session = useSession()
  if (session.status !== "signed-in") return null
  if (!props.overview) return <p role="status"><Spinner aria-hidden="true" /> Loading conversations…</p>
  const { conversations } = props.overview
  if (props.foreign || conversations.kind === "error") return (
    <section className="chat-access">
      <h1>Chat</h1>
      <Alert role="alert" variant="destructive"><AlertDescription>
        {conversations.kind === "error" ? conversations.message : "This conversation belongs to another agent."}
      </AlertDescription></Alert>
      <AgentSwitcher />
      {props.foreign ? <LinkButton href="/chat/">Start a chat here</LinkButton>
        : <Button isDisabled={props.blocked} onPress={() => props.reload()}>Reconnect</Button>}
    </section>
  )
  return (
    <SidebarProvider className="chat-layout">
      <ChatContent props={props} name={activeAgent(session.session)?.name || "Your agent"} rows={conversations.data} />
    </SidebarProvider>
  )
}
