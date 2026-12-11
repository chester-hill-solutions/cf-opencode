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
import { SiteHeader } from "../shared/site-header"
import { AuthForm } from "../shared/token-form"
import { signOut, useSession, type SessionState } from "../shared/session"
import { conversationKey, validAgentRef, type AgentRef } from "../../src/tenancy"
import { readWorkTurnLink } from "../../src/work-turn-link"
import { loadOverview, type Conversation, type Overview } from "./data"
import { dateTime } from "./work-data"
import { WorkPanel } from "./work-panel"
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
  | { type: "accepted"; key: string; at: number }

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
        { key: event.key, lastSeenAt: event.at },
        ...previous.data.filter((item) => item.key !== event.key),
      ]
      return { ...state, data: { ...state.data, conversations: { ...previous, data } } }
    }
  }
}
type Selection = { key: string; fresh: boolean; turnID?: string }
type Recovery = { scope: string | null; entries: WorkSubmission[] }
const emptyRecovery: Recovery = { scope: null, entries: [] }
const money = (amount: number) =>
  new Intl.NumberFormat("en-CA", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 4,
  }).format(amount)

function restoredSelection(entries: WorkSubmission[]): Selection | null {
  const link = readWorkTurnLink(window.location.search)
  if (link) return { key: link.conversation, fresh: false, turnID: link.turnID }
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
  data, email, pending, checkedAt, onRefresh, onSignOut,
}: {
  data: Overview
  email: string
  pending: boolean
  checkedAt: number | null
  onRefresh(): void
  onSignOut(): void
}) {
  return (
    <section className="settings-section token-section" aria-labelledby="workspace-connect">
      <div className="section-heading">
        <div>
          <h2 id="workspace-connect">Account</h2>
          <p>Signed in as {email}.</p>
        </div>
      </div>
      <div className="overview-status" role="status">
        <OverviewStatus pending={pending} data={data} />
        {checkedAt !== null && (
          <span>Last checked {dateTime(checkedAt)}. Refresh for updates.</span>
        )}
      </div>
      <div className="setup-actions">
        <Button variant="outline" onPress={onRefresh} isDisabled={pending}>
          Refresh
        </Button>
        <Button variant="ghost" onPress={onSignOut}>
          Sign out
        </Button>
      </div>
    </section>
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
        <LinkButton href="/settings/#model-runtime" variant="outline">
          Manage limits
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
            <dl className="usage-grid">
              <div>
                <dt>Reported spend</dt>
                <dd>{money(usage.costUSD)}</dd>
              </div>
              <div>
                <dt>Reserved for turns</dt>
                <dd>{money(usage.reservedUSD)}</dd>
              </div>
              <div>
                <dt>Admitted total</dt>
                <dd>{money(usage.admittedUSD)}</dd>
              </div>
              <div>
                <dt>Daily admission budget</dt>
                <dd>{usage.budgetUSD === 0 ? "No limit" : money(usage.budgetUSD)}</dd>
              </div>
            </dl>
            <p className="connection-note">
              Reported spend and reservations are separate. The daily budget gates new turns; an
              admitted turn can exceed it.
            </p>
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
  const matches = (item: Conversation) => item.key.toLowerCase().includes(filter.toLowerCase())
  return (
    <>
      <Field className="conversation-filter">
        <FieldLabel htmlFor="conversation-filter">Find a conversation</FieldLabel>
        <Input
          id="conversation-filter"
          type="search"
          value={filter}
          onChange={(event) => onFilter(event.target.value)}
          placeholder="Filter by conversation key"
        />
      </Field>
      <ul className="conversation-list">
        {conversations.filter(matches).map((item) => (
          <li key={item.key}>
            <div>
              <strong>{item.key}</strong>
              <span>Last API activity {dateTime(item.lastSeenAt)}</span>
            </div>
            <Button
              variant="outline"
              onPress={(event) => onOpen(item.key, false, pressTarget(event))}
              aria-label={`Open conversation ${item.key}`}
            >
              Open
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
  const binding = session.status === "signed-in" ? session.session.binding : null
  if (!binding || typeof binding !== "object") return undefined
  const agent = binding as AgentRef
  return validAgentRef(agent) ? agent : undefined
}

function openNewSessionConversation(session: SessionState, target: Element, open: (key: string, fresh: boolean, target: Element) => void) {
  const agent = agentForSession(session)
  if (agent) open(conversationKey(agent, `work-${crypto.randomUUID()}`), true, target)
}

export function WorkspaceApp() {
  const { refresh, ...session } = useSession()
  const userID = session.status === "signed-in" ? session.session.user.id : ""
  const [state, dispatchLoad] = useReducer(reduceLoad, initialLoadState)
  const [refreshing, setRefreshing] = useState(false)
  const [selection, select] = useState<Selection | null>(null)
  const [recovery, setRecovery] = useState<Recovery>(emptyRecovery)
  const [filter, setFilter] = useState("")
  const request = useRef<AbortController | null>(null)
  const opener = useRef<HTMLElement | null>(null)
  const restoredScope = useRef<string | null>(null)
  // The last successful overview survives a refresh so the connection row does
  // not collapse back into its loading state while the next request is in flight.
  const lastLoaded = useRef<{ data: Overview; at: number } | null>(null)
  const pending = state.kind === "loading" || refreshing
  const latest = state.kind === "loaded" ? { data: state.data, at: state.at } : lastLoaded.current
  const data = latest?.data ?? null
  const checkedAt = latest?.at ?? null
  const conversations = data?.conversations.kind === "ready" ? data.conversations.data : null
  const bothFailed = data?.conversations.kind === "error" && data?.usage.kind === "error"
  const authFailed = !!data && [data.conversations, data.usage].some(
    resource => resource.kind === "error" && rejectedToken(resource.message)
  )
  const connected = !!data && !authFailed

  const load = useCallback(async () => {
    if (!userID) return
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    if (lastLoaded.current) setRefreshing(true)
    else dispatchLoad({ type: "start" })
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)])
    try {
      const [next, scope] = await Promise.all([loadOverview("", signal), workSubmissionScope(userID)])
      if (controller.signal.aborted) return
      const at = Date.now()
      lastLoaded.current = { data: next, at }
      dispatchLoad({ type: "loaded", data: next, at })
      if (next.usage.kind !== "ready" && next.conversations.kind !== "ready") return
      const entries = readWorkSubmissions(scope)
      setRecovery({ scope, entries })
      if (restoredScope.current !== scope) {
        restoredScope.current = scope
        select(current => current ?? restoredSelection(entries))
      }
    } finally {
      if (request.current === controller) setRefreshing(false)
    }
  }, [userID])

  function recordAccepted(key: string) {
    dispatchLoad({ type: "accepted", key, at: Date.now() })
  }

  function openConversation(key: string, fresh: boolean, target: Element) {
    opener.current = target instanceof HTMLElement ? target : null
    select({ key, fresh })
  }

  const startConversation = (target: Element) =>
    openNewSessionConversation(session, target, openConversation)

  function closeConversation() {
    select(null)
    opener.current?.focus()
  }

  function disconnect() {
    request.current?.abort()
    lastLoaded.current = null
    setRefreshing(false)
    dispatchLoad({ type: "reset" })
    restoredScope.current = null
    setRecovery(emptyRecovery)
    select(null)
    void signOut().catch(() => refresh(true))
  }

  const recoveryScope = recovery.scope
  function recordSubmissions(entries: WorkSubmission[]) {
    setRecovery(current => current.scope === recoveryScope ? { ...current, entries } : current)
  }

  /**
   * @effect Load the overview once the server says this browser has a session.
   * @effect-deps load, session.status
   * @effect-side-effects Abort the overview request on unmount or sign-out.
   * @effect-why-not-loader The session arrives asynchronously from /api/session.
   */
  useEffect(() => {
    if (session.status === "signed-in") {
      void load()
    } else {
      lastLoaded.current = null
      dispatchLoad({ type: "reset" })
      setRecovery(emptyRecovery)
      select(null)
    }
    return () => request.current?.abort()
  }, [load, session.status])

  return (
    <>
      <SiteHeader page="workspace" />
      <main id="main" className="content-layout">
        <div className="page-heading">
          <h1>Workspace</h1>
          <p className="lead">
            Start agent work, return to a conversation, and review its replies.
          </p>
        </div>
        {session.status !== "signed-in" ? (
          <AuthForm />
        ) : connected && data ? (
          <ConnectedRow
            data={data}
            email={session.session.user.email}
            pending={pending}
            checkedAt={checkedAt}
            onRefresh={() => void load()}
            onSignOut={disconnect}
          />
        ) : (
          <section className="settings-section token-section" aria-labelledby="workspace-connect">
            <div className="section-heading">
              <div>
                <h2 id="workspace-connect">Workspace</h2>
                <p>
                  {pending
                    ? "Loading your workspace…"
                    : authFailed
                      ? "Your session expired. Sign in again."
                      : "Preparing your workspace…"}
                </p>
              </div>
            </div>
            {!pending && (
              <div className="setup-actions">
                <Button variant="outline" onPress={() => void load()}>
                  Try again
                </Button>
              </div>
            )}
          </section>
        )}
        {connected && data && !bothFailed && (
          <div className="work-actions">
            <Button onPress={(event) => startConversation(pressTarget(event))}>
              New conversation
            </Button>
            <RecoverRequests entries={recovery.entries} selected={selection?.key} open={openConversation} />
          </div>
        )}
        {selection && (
          <WorkPanel
            key={selection.key}
            token=""
            conversation={selection.key}
            fresh={selection.fresh} initialTurnID={selection.turnID}
              recoveryScope={recoveryScope}
              submission={recovery.entries.find(entry => entry.conversation === selection.key)}
              onSubmissions={recordSubmissions}
            onAccepted={recordAccepted}
            onClose={closeConversation}
          />
        )}
        {connected && data && (
          <>
            <ConversationsSection
              data={data}
              conversations={conversations}
              filter={filter}
              onFilter={setFilter}
              onOpen={openConversation}
              onCreate={startConversation}
            />
            <UsageSection data={data} />
          </>
        )}
        {!connected && !pending && (
          <p className="connection-note">
            New here? <a href="/onboarding/">Connect a provider →</a>
          </p>
        )}
      </main>
    </>
  )
}
