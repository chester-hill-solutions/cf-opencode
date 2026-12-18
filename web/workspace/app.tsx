import { GoalLauncher } from "../objective/goal-dialog"
import { ObjectivePanel } from "../objective/panel"
import { useCallback, useEffect, useReducer, useRef, useState } from "react"
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Field,
  FieldLabel,
  Input,
  LinkButton,
  Status,
} from "@aboiteau/ui"
import { AgentSwitcher } from "../shared/agent-switcher"
import { sameBinding, scopeKey } from "../shared/agent-scope"
import { SiteHeader } from "../shared/site-header"
import { AuthForm } from "../shared/token-form"
import { signOut, useSession, type SessionState } from "../shared/session"
import { agentKeyPrefix, conversationKey, validAgentRef, type AgentRef } from "../../src/tenancy"
import { readWorkLink } from "../shared/work-link"
import { loadOverview, type Conversation, type Overview, type Usage } from "./data"
import { dateTime } from "./work-data"
import type { BranchReference } from "../../src/workspace-repository"
import { pendingBranches, type BranchAttempt } from "./branch-recovery"
import { ChatWorkspace } from "../chat/app"
import { WorkPanel } from "./work-panel"
import { RecentRequestsButton } from "./recent-requests"
import { ClaimedWorkResults } from "./work-run-claimed-results"
import { readWorkSubmissions, workSubmissionScope, type WorkSubmission } from "./work-submissions"

type LoadState =
  | { kind: "empty" }
  | { kind: "loading" }
  | { kind: "loaded"; data: Overview; at: number }

type LoadEvent =
  | { type: "start" }
  | { type: "loaded"; data: Overview; at: number }
  | { type: "reset" }
  | { type: "accepted"; key: string; at: number; branch?: BranchReference }

const initialLoadState: LoadState = { kind: "empty" }

/** Explicit load transitions; a 401 reset and an accepted turn both land here. */
function reduceLoad(state: LoadState, event: LoadEvent): LoadState {
  switch (event.type) {
    case "start":
      return { kind: "loading" }
    case "loaded":
      return { kind: "loaded", data: event.data, at: event.at }
    case "reset":
      return { kind: "empty" }
    case "accepted": {
      if (state.kind !== "loaded" || state.data.conversations.kind !== "ready") return state
      const previous = state.data.conversations
      const data = [
        { ...previous.data.find(item => item.key === event.key), key: event.key, lastSeenAt: event.at,
          ...(event.branch && { branch: event.branch }) },
        ...previous.data.filter((item) => item.key !== event.key),
      ]
      return { ...state, data: { ...state.data, conversations: { ...previous, data } } }
    }
  }
}
type Selection = { key: string; fresh: boolean; turnID?: string; focusPrompt?: boolean }
type Recovery = { scope: string | null; entries: WorkSubmission[] }
const emptyRecovery: Recovery = { scope: null, entries: [] }
const money = (amount: number) =>
  new Intl.NumberFormat("en-CA", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 4,
  }).format(amount)

function newConversation(agent: AgentRef) {
  return conversationKey(agent, `work-${crypto.randomUUID()}`)
}

function foreignLink(agent: AgentRef) {
  const link = readWorkLink(window.location.search)
  const prefix = agentKeyPrefix(agent)
  return link && (!link.conversation.startsWith(prefix) || link.conversation.length === prefix.length)
}

/** Consume the one-shot onboarding intent only after a verified overview read. */
function restoredSelection(entries: WorkSubmission[], agent: AgentRef, autoRecover: boolean): Selection | null {
  const url = new URL(window.location.href)
  if (url.searchParams.has("objective")) return null
  const fresh = url.searchParams.getAll("new")
  const link = readWorkLink(url.search)
  if (fresh.length) {
    url.searchParams.delete("new")
    window.history.replaceState(window.history.state, "", url)
  }
  if (foreignLink(agent)) return null
  if (link) return { key: link.conversation, fresh: false, turnID: link.turnID }
  if (fresh.length === 1 && fresh[0] === "1") return { key: newConversation(agent), fresh: true, focusPrompt: true }
  if (!autoRecover) return null
  const entry = entries.find(value => value.kind !== "receipt") ?? entries[0]
  return entry ? { key: entry.conversation, fresh: true } : null
}

/**
 * react-aria's PressEvent has no currentTarget: its `target` is the control that
 * received the press (the DOM event's currentTarget), never one of its children,
 * so it is the element to restore focus to.
 */
function pressTarget(event: { target: Element }): Element {
  return event.target
}

function rejectedToken(message: string): boolean {
  return /token (?:was )?rejected|unauthori[sz]ed|401/i.test(message)
}

function connectionMessage(message: string): string {
  return rejectedToken(message) ? "Your session expired. Sign in again." : message
}

function RecoverRequests({
  entries, selected, open,
}: { entries: WorkSubmission[]; selected: string | undefined; open(key: string, fresh: boolean, target: Element): void }) {
  return entries.filter(entry => entry.kind !== "receipt" && entry.conversation !== selected).map(entry => (
    <Button key={entry.conversation} variant="outline" onPress={event => open(entry.conversation, true, pressTarget(event))}>
      Recover request in {entry.conversation}
    </Button>
  ))
}

function ConnectedRow({
  data, email, pending, checkedAt, onRefresh, onSignOut, conversationOpen, switching, onSwitching,
}: {
  data: Overview | null
  email: string
  conversationOpen: boolean
  switching: boolean
  onSwitching(value: boolean): void
  pending: boolean
  checkedAt: number | null
  onRefresh(): void
  onSignOut(): void
}) {
  return (
    <section className="settings-section token-section" aria-labelledby="workspace-connect">
      <div className="section-heading">
        <div>
          <h2 id="workspace-connect">Aboiteau account</h2>
          <p>Signed in as {email}.</p>
        </div>
      </div>
      <AgentSwitcher disabled={pending} dirty={conversationOpen} onPendingChange={onSwitching}
        confirmDiscard="Switch agents and close this conversation? Unsaved edits will be lost." />
      <div className="overview-status" role="status">
        <OverviewStatus pending={pending} data={data} />
        {checkedAt !== null && (
          <span>Last checked {dateTime(checkedAt)}. Refresh for updates.</span>
        )}
      </div>
      <div className="setup-actions" inert={switching}>
        <Button variant="outline" onPress={onRefresh} isDisabled={pending}>
          Refresh
        </Button>
        <LinkButton href="/settings/#providers" variant="outline">Providers &amp; API keys</LinkButton>
        <Button variant="ghost" onPress={onSignOut}>
          Sign out
        </Button>
      </div>
    </section>
  )
}

function usageOvershoot(usage: Usage): string {
  const value = usage.exposure?.overshootUSD
  return value === undefined || value === null ? "Not measured" : money(value)
}

function usageUnknownCount(usage: Usage): number {
  return usage.exposure?.unknown.acknowledgedCount ?? usage.unknownReconciliationCount ?? 0
}

function usageExposureNote(usage: Usage): string {
  const defaultLabel = "Daily admission gate: gates new turns and authorized calls. It is not a provider spending cap; running or unpriced usage can exceed it."
  const label = usage.exposure?.guarantee.label ?? defaultLabel
  const catalog = usage.exposure ? ` Price catalog ${usage.exposure.catalogVersion}.` : ""
  const overshoot = usage.exposure?.overshootUSD === undefined || usage.exposure?.overshootUSD === null
    ? " Overshoot is shown only where a settled source recorded its hold." : ""
  return label + catalog + overshoot
}

function UsageGrid({ usage }: { usage: Usage }) {
  return (
    <dl className="usage-grid">
      <div>
        <dt>Reported spend (actual)</dt>
        <dd>{money(usage.costUSD)}</dd>
      </div>
      <div>
        <dt>Reserved (worst-case holds)</dt>
        <dd>{money(usage.exposure?.worstCaseReservedUSD ?? usage.reservedUSD)}</dd>
      </div>
      <div>
        <dt>Admitted total</dt>
        <dd>{money(usage.admittedUSD)}</dd>
      </div>
      <div>
        <dt>Daily admission budget</dt>
        <dd>{usage.budgetUSD === 0 ? "No limit" : money(usage.budgetUSD)}</dd>
      </div>
      <div>
        <dt>Overshoot above holds</dt>
        <dd>{usageOvershoot(usage)}</dd>
      </div>
      <div>
        <dt>Unknown reconciliation receipts</dt>
        <dd>{usageUnknownCount(usage)}</dd>
      </div>
    </dl>
  )
}

function UsageSection({ data }: { data: Overview }) {
  const usage = data.usage.kind === "ready" ? data.usage.data : null
  return (
    <section className="overview-section" aria-labelledby="usage-heading">
      <div className="overview-section-heading">
        <div>
          <h2 id="usage-heading">Today’s reported usage</h2>
        </div>
        <LinkButton href="/settings/#permissions" variant="outline">
          Review limits
        </LinkButton>
      </div>
      {data.usage.kind === "error" ? (
        <Alert variant="destructive" role="alert">
          <AlertTitle>Usage unavailable</AlertTitle>
          <AlertDescription>{connectionMessage(data.usage.message)}</AlertDescription>
        </Alert>
      ) : (
        usage && (
          <>
            <p className="section-description">{usage.date} · UTC day · All amounts in USD</p>
            <UsageGrid usage={usage} />
            <p className="connection-note">{usageExposureNote(usage)}</p>
            {usage.historicalUsageUnreconciled && (
              <Alert className="setup-notice" role="status">
                <AlertTitle>Some usage remains unreconciled</AlertTitle>
                <AlertDescription>
                  Reported totals may be incomplete. Unknown costs are not zero.
                  {usage.unknownReconciliationCount
                    ? ` ${usage.unknownReconciliationCount} unknown reconciliation receipt(s) recorded.`
                    : ""}
                </AlertDescription>
              </Alert>
            )}
          </>
        )
      )}
    </section>
  )
}

function OverviewStatus({ pending, data }: { pending: boolean; data: Overview | null }) {
  if (pending) return <Status tone="busy">Loading conversations and usage…</Status>
  if (!data) return <Status tone="neutral">Not connected</Status>
  const available = [data.usage, data.conversations].filter(resource => resource.kind === "ready").length
  if (available === 2) return <Status tone="success">Connected</Status>
  if (available === 1) return <Status tone="warning">Partially available</Status>
  return <Status tone="error">Connection unavailable</Status>
}

function ConversationList({
  conversations,
  filter,
  onFilter,
  onOpen,
  onCreate,
}: {
  conversations: Conversation[]
  filter: string
  onFilter(value: string): void
  onOpen(key: string, fresh: boolean, target: Element): void
  onCreate(target: Element): void
}) {
  if (!conversations.length) {
    return (
      <div className="empty-panel">
        <h3>No conversations yet</h3>
        <p>Start a conversation here. Slack and API conversations also appear here.</p>
        <Button
          variant="outline"
          onPress={(event) => onCreate(pressTarget(event))}
        >
          Start a conversation
        </Button>
      </div>
    )
  }
  const matches = (item: Conversation) => [item.key, item.branch?.workingBranch].some(value => value?.toLowerCase().includes(filter.toLowerCase()))
  return (
    <>
      <Field className="conversation-filter">
        <FieldLabel htmlFor="conversation-filter">Find a conversation</FieldLabel>
        <Input
          id="conversation-filter"
          type="search"
          value={filter}
          onChange={(event) => onFilter(event.target.value)}
          placeholder="Filter by key or branch"
        />
      </Field>
      <ul className="conversation-list">
        {conversations.filter(matches).map((item) => (
          <li key={item.key}>
            <div>
              <strong>{item.branch?.workingBranch ?? item.key}</strong>
              {item.branch && <span className="conversation-key">{item.key}</span>}
              <span>Last API activity {dateTime(item.lastSeenAt)}</span>
            </div>
            <Button
              variant="outline"
              onPress={(event) => onOpen(item.key, false, pressTarget(event))}
              aria-label={item.branch ? "Resume branch " + item.branch.workingBranch : `Open conversation ${item.key}`}
            >
              {item.branch ? "Resume branch" : "Open"}
            </Button>
          </li>
        ))}
      </ul>
      {!conversations.some(matches) && (
        <p className="empty-panel" role="status">
          No conversations match “{filter}”. Clear the search to see all conversations.
        </p>
      )}
      <p className="connection-note">
        Open a conversation to see its queue, recent turns, and retained replies.
      </p>
    </>
  )
}

function ConversationsSection({
  data,
  conversations,
  filter,
  onFilter,
  onOpen,
  onCreate,
}: {
  data: Overview
  conversations: Conversation[] | null
  filter: string
  onFilter(value: string): void
  onOpen(key: string, fresh: boolean, target: Element): void
  onCreate(target: Element): void
}) {
  return (
    <>
      <ClaimedWorkResults />
      <section className="overview-section" aria-labelledby="conversations-heading">
        <div className="overview-section-heading">
          <div>
            <h2 id="conversations-heading">Conversations</h2>
          </div>
          {conversations && <Status>{conversations.length} known</Status>}
        </div>
        {data.conversations.kind === "error" ? (
          <Alert variant="destructive" role="alert">
            <AlertTitle>Conversations unavailable</AlertTitle>
            <AlertDescription>{connectionMessage(data.conversations.message)}</AlertDescription>
          </Alert>
        ) : conversations ? (
          <ConversationList
            conversations={conversations}
            filter={filter}
            onFilter={onFilter}
            onOpen={onOpen}
            onCreate={onCreate}
          />
        ) : null}
      </section>
    </>
  )
}

function agentForSession(session: SessionState): AgentRef | undefined {
  if (session.status !== "signed-in") return undefined
  const { binding, agents } = session.session
  if (agents && !agents.some(agent => sameBinding(session.session, agent))) return undefined
  if (!binding || typeof binding !== "object") return undefined
  const agent = binding as AgentRef
  return validAgentRef(agent) ? agent : undefined
}

function useWorkspaceOverview(userID: string, { tenantID, agentID }: AgentRef, autoRecover: boolean) {
  const [state, dispatchLoad] = useReducer(reduceLoad, initialLoadState)
  const [refreshing, setRefreshing] = useState(false)
  const [selection, select] = useState<Selection | null>(null)
  const [recovery, setRecovery] = useState<Recovery>(emptyRecovery)
  const request = useRef<AbortController | null>(null)
  const restoredScope = useRef<string | null | undefined>(undefined)
  // The last successful overview survives a refresh so the connection row does
  // not collapse back into its loading state while the next request is in flight.
  const lastLoaded = useRef<{ data: Overview; at: number } | null>(null)
  const pending = state.kind !== "loaded" || refreshing
  const latest = state.kind === "loaded" ? { data: state.data, at: state.at } : lastLoaded.current
  const data = latest?.data ?? null
  const checkedAt = latest?.at ?? null
  const load = useCallback(async () => {
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    if (lastLoaded.current) setRefreshing(true)
    else dispatchLoad({ type: "start" })
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)])
    try {
      const agent = { tenantID, agentID }
      const [next, scope] = await Promise.all([loadOverview("", signal, agent), workSubmissionScope(userID)])
      if (controller.signal.aborted) return
      const at = Date.now()
      lastLoaded.current = { data: next, at }
      dispatchLoad({ type: "loaded", data: next, at })
      if (next.accessDenied) {
        select(null)
        setRecovery(emptyRecovery)
        return
      }
      if (next.usage.kind !== "ready" && next.conversations.kind !== "ready") return
      const entries = readWorkSubmissions(scope, agent)
      setRecovery({ scope, entries })
      if (restoredScope.current !== scope) {
        restoredScope.current = scope
        const initial = restoredSelection(entries, agent, autoRecover)
        select(current => current ?? initial)
      }
    } finally {
      if (request.current === controller) setRefreshing(false)
    }
  }, [userID, tenantID, agentID, autoRecover])

  /**
   * @effect Load only the current agent's overview and local recovery entries.
   * @effect-deps load
   * @effect-side-effects Abort work when signing out or switching sessions.
   * @effect-why-not-loader The session is resolved by the browser.
   */
  useEffect(() => {
    void load()
    return () => request.current?.abort()
  }, [load])
  return { data, checkedAt, pending, load, selection, select, recovery, setRecovery, dispatchLoad }
}

function BranchRecovery({ attempts, conversations, open, active }: {
  active: boolean
  attempts: BranchAttempt[]; conversations: Conversation[] | null
  open(key: string, fresh: boolean, target: Element): void
}) {
  if (active) return null
  return attempts.filter(entry => !conversations?.some(row => row.key === entry.conversation && row.branch)).map(entry =>
    <Button variant="outline" key={entry.conversation} onPress={event => open(entry.conversation, false, pressTarget(event))}>
      Resume branch {entry.selection.workingBranch}
    </Button>)
}

function overviewFailed(data: Overview) {
  return data.conversations.kind === "error" && data.usage.kind === "error"
}

function SignedInWorkspace({ agent, userID, email, disconnect, autoRecover, chat }: {
  chat: boolean
  agent: AgentRef; userID: string; email: string; disconnect(): void; autoRecover: boolean
}) {
  const { data, checkedAt, pending, load, selection, select, recovery, setRecovery, dispatchLoad } = useWorkspaceOverview(userID, agent, autoRecover)
  const [switching, setSwitching] = useState(false)
  const [filter, setFilter] = useState("")
  const opener = useRef<HTMLElement | null>(null)
  function recordAccepted(key: string, branch?: BranchReference) {
    dispatchLoad({ type: "accepted", key, at: Date.now(), branch })
  }

  function openConversation(key: string, fresh: boolean, target: Element) {
    if (selection && selection.key !== key && !window.confirm("Close the current conversation? Unsaved edits will be lost.")) return
    opener.current = target instanceof HTMLElement ? target : null
    select({ key, fresh })
  }

  const startConversation = (target: Element) =>
    openConversation(newConversation(agent), true, target)

  function closeConversation() {
    select(null)
    opener.current?.focus()
  }

  const recoveryScope = recovery.scope
  const selectedKey = selection?.key
  function recordSubmissions(entries: WorkSubmission[]) {
    setRecovery(current => current.scope === recoveryScope ? { ...current, entries } : current)
  }

  if (chat) return <ChatWorkspace agent={agent} overview={data} reload={load} blocked={pending}
    foreign={Boolean(foreignLink(agent))} selection={selection} select={select} recovery={recovery}
    onSubmissions={recordSubmissions} onAccepted={recordAccepted} />
  const account = <ConnectedRow data={data} email={email} pending={pending} checkedAt={checkedAt} onRefresh={() => void load()}
    onSignOut={disconnect} conversationOpen={Boolean(selection)} switching={switching} onSwitching={setSwitching} />
  if (!data) return account
  const conversations = data.conversations.kind === "ready" ? data.conversations.data : null
  const attempts = pendingBranches(recoveryScope, agentKeyPrefix(agent))
  const bothFailed = overviewFailed(data)
  return (
    <>
      {account}
      {foreignLink(agent) && <p role="alert">This conversation belongs to another workspace. Choose the matching agent or sign in with the account that received the link.</p>}
      {!bothFailed && (
        <div className="work-actions" inert={switching}>
          <Button onPress={event => startConversation(pressTarget(event))}>New conversation</Button>
          <RecentRequestsButton recovery={recovery} conversation={selectedKey} />
          <GoalLauncher agent={agent} />
          <ObjectivePanel />
          <BranchRecovery active={Boolean(selection)} attempts={attempts} conversations={conversations} open={openConversation} />
          <RecoverRequests entries={recovery.entries} selected={selectedKey} open={openConversation} />
        </div>
      )}
      <div inert={switching}>
        {selection && (
          <WorkPanel key={selection.key} token="" conversation={selection.key} fresh={selection.fresh}
            branch={{ onSaved: recordAccepted, listed: conversations?.find(item => item.key === selection.key)?.branch,
              attempt: attempts.find(item => item.conversation === selection.key) }}
            focusPrompt={selection.focusPrompt} initialTurnID={selection.turnID} recoveryScope={recoveryScope}
            submission={recovery.entries.find(entry => entry.conversation === selection.key)}
            onSubmissions={recordSubmissions} onAccepted={recordAccepted} onClose={closeConversation} />
        )}
        <ConversationsSection data={data} conversations={conversations} filter={filter} onFilter={setFilter}
          onOpen={openConversation} onCreate={startConversation} />
        <UsageSection data={data} />
      </div>
    </>
  )
}

function shouldRecover(chat: boolean, scope?: string) {
  return !chat && (!scope || scope === "initial")
}

function WorkspaceSession({ chat }: { chat: boolean }) {
  const session = useSession()
  if (session.status === "loading") return <Status role="status" tone="busy">Checking your account…</Status>
  if (session.status === "signed-out") return <>
    <AuthForm />
    <p className="connection-note">New here? <a href="/onboarding/">Set up your workspace →</a></p>
  </>
  const agent = agentForSession(session)
  if (session.status === "error" || !agent) return <>
    {session.status === "signed-in" && <section className="settings-section token-section" aria-labelledby="workspace-connect">
      <h2 id="workspace-connect">Aboiteau account</h2>
      <p>Signed in as {session.session.user.email}.</p>
      <AgentSwitcher />
    </section>}
    <Alert role="alert" variant="destructive">
      <AlertTitle>Workspace access unavailable</AlertTitle>
      <AlertDescription>{session.status === "error" ? session.message
        : session.session.agents?.length ? "Switch to an available agent to continue."
        : "Sign in again or ask your operator to check your agent access."}</AlertDescription>
      <Button variant="outline" onPress={() => void session.refresh(true)}>Try again</Button>
    </Alert>
    <ClaimedWorkResults />
  </>
  return <SignedInWorkspace chat={chat} key={scopeKey(session.session)} agent={agent} userID={session.session.user.id}
    autoRecover={shouldRecover(chat, session.session.agentScope)}
    email={session.session.user.email} disconnect={() => void signOut().catch(() => session.refresh(true))} />
}

export function WorkspaceApp({ chat = false }: { chat?: boolean }) {
  if (chat) return <div className="chat-page">
    <SiteHeader page="chat" />
    <main id="main" className="chat-main">
      <WorkspaceSession chat />
    </main>
  </div>
  return <>
    <SiteHeader page="workspace" />
    <main id="main" className="content-layout">
      <div className="page-heading">
        <h1>Workspace</h1>
        <p className="lead">Start agent work, return to a conversation, and review its replies.</p>
      </div>
      <WorkspaceSession chat={false} />
    </main>
  </>
}
