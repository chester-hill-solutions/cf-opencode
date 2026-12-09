import { useCallback, useEffect, useRef, useState } from "react"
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
import { TokenForm } from "../shared/token-form"
import { TOKEN_KEY, readToken, rememberToken } from "../shared/api"
import { readWorkTurnLink } from "../../src/work-turn-link"
import { loadOverview, type Overview } from "./data"
import { dateTime } from "./work-data"
import { WorkPanel } from "./work-panel"
import { readWorkSubmissions, workSubmissionScope, type WorkSubmission } from "./work-submissions"

type LoadState =
  | { kind: "empty" }
  | { kind: "loading" }
  | { kind: "loaded"; token: string; data: Overview; at: number }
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

function storageNoteFor(credential: string): string {
  return rememberToken(credential)
    ? ""
    : "Browser storage is unavailable. Enter your token again next time."
}

function rejectedToken(message: string): boolean {
  return /token (?:was )?rejected|unauthori[sz]ed|401/i.test(message)
}

function connectionMessage(message: string): string {
  return rejectedToken(message)
    ? "Your session expired or the API token was rejected. Paste a valid token and reconnect."
    : message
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
  data, pending, checkedAt, storageNote, onRefresh, onDisconnect,
}: {
  data: Overview
  pending: boolean
  checkedAt: number | null
  storageNote: string
  onRefresh(): void
  onDisconnect(): void
}) {
  return (
    <section className="settings-section token-section" aria-labelledby="workspace-connect">
      <div className="section-heading">
        <div>
          <h2 id="workspace-connect">Account</h2>
          <p>Signed in with the API token saved in this browser.</p>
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
        <Button variant="ghost" onPress={onDisconnect}>
          Disconnect
        </Button>
      </div>
      {storageNote && (
        <p role="status" className="connection-note">
          {storageNote}
        </p>
      )}
    </section>
  )
}

function SignInForm({
  token, setToken, pending, authFailed, storageNote, onConnect,
}: {
  token: string
  setToken(value: string): void
  pending: boolean
  authFailed: boolean
  storageNote: string
  onConnect(): void
}) {
  return (
    <section className="settings-section token-section" aria-labelledby="workspace-connect">
      <div className="section-heading">
        <div>
          <h2 id="workspace-connect">Sign in</h2>
          <p>Use the same API token as setup and settings.</p>
        </div>
      </div>
      {authFailed && (
        <Alert variant="destructive" role="alert" className="connection-feedback">
          <AlertTitle>Session expired</AlertTitle>
          <AlertDescription>
            Your session expired or the API token was rejected. Paste a valid token and reconnect.
          </AlertDescription>
        </Alert>
      )}
      <TokenForm
        token={token}
        setToken={setToken}
        pending={pending}
        connect={onConnect}
        label={authFailed ? "Reconnect" : "Connect"}
      />
      {storageNote && (
        <p role="status" className="connection-note">
          {storageNote}
        </p>
      )}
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

export function WorkspaceApp() {
  const [token, setToken] = useState(readToken)
  const [state, setState] = useState<LoadState>({ kind: "empty" })
  const [refreshing, setRefreshing] = useState(false)
  const [selection, select] = useState<Selection | null>(null)
  const [recovery, setRecovery] = useState<Recovery>(emptyRecovery)
  const [filter, setFilter] = useState("")
  const [storageNote, setStorageNote] = useState("")
  const request = useRef<AbortController | null>(null)
  const opener = useRef<HTMLElement | null>(null)
  const restoredScope = useRef<string | null>(null)
  // The last successful overview survives a refresh so the connection row does
  // not collapse back into the token form while the next request is in flight.
  const lastLoaded = useRef<{ token: string; data: Overview; at: number } | null>(null)
  // An aborted load can leave the last state at "loading"; without a token
  // there is nothing pending, and the next token edit resets the state.
  const pending = token.trim() !== "" && (state.kind === "loading" || refreshing)
  const latest = state.kind === "loaded" ? { token: state.token, data: state.data, at: state.at } : lastLoaded.current
  const data = latest && latest.token === token.trim() ? latest.data : null
  const checkedAt = latest && latest.token === token.trim() ? latest.at : null
  const conversations = data?.conversations.kind === "ready" ? data.conversations.data : null
  const bothFailed = data?.conversations.kind === "error" && data?.usage.kind === "error"
  const authFailed = !!data && [data.conversations, data.usage].some(
    resource => resource.kind === "error" && rejectedToken(resource.message)
  )
  const connected = !!data && !authFailed

  const load = useCallback(async (value: string) => {
    const credential = value.trim()
    if (!credential) return
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    if (lastLoaded.current?.token === credential) setRefreshing(true)
    else setState({ kind: "loading" })
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)])
    try {
      const [next, scope] = await Promise.all([loadOverview(credential, signal), workSubmissionScope(credential)])
      if (controller.signal.aborted) return
      const at = Date.now()
      lastLoaded.current = { token: credential, data: next, at }
      setState({
        kind: "loaded",
        token: credential,
        data: next,
        at,
      })
      if (next.usage.kind !== "ready" && next.conversations.kind !== "ready") return
      const entries = readWorkSubmissions(scope)
      setRecovery({ scope, entries })
      if (restoredScope.current !== scope) {
        restoredScope.current = scope
        select(current => current ?? restoredSelection(entries))
      }
      setStorageNote(storageNoteFor(credential))
    } finally {
      if (request.current === controller) setRefreshing(false)
    }
  }, [])

  function recordAccepted(key: string) {
    const lastSeenAt = Date.now()
    setState((current) => {
      if (current.kind !== "loaded" || current.token !== token.trim()) return current
      const previous = current.data.conversations
      if (previous.kind !== "ready") return current
      const data = [{ key, lastSeenAt }, ...previous.data.filter((item) => item.key !== key)]
      return { ...current, data: { ...current.data, conversations: { ...previous, data } } }
    })
  }

  function openConversation(key: string, fresh: boolean, target: Element) {
    opener.current = target instanceof HTMLElement ? target : null
    select({ key, fresh })
  }

  function closeConversation() {
    select(null)
    opener.current?.focus()
  }

  function disconnect() {
    request.current?.abort()
    lastLoaded.current = null
    setRefreshing(false)
    setToken("")
    restoredScope.current = null
    setRecovery(emptyRecovery)
    select(null)
    try {
      localStorage.removeItem(TOKEN_KEY)
    } catch {
      /* Browser storage is optional. */
    }
    setStorageNote("Disconnected. The saved API token was removed from this browser.")
  }

  const recoveryScope = recovery.scope
  function recordSubmissions(entries: WorkSubmission[]) {
    setRecovery(current => current.scope === recoveryScope ? { ...current, entries } : current)
  }

  /**
   * @effect Reconnect with a token already stored in this browser.
   * @effect-deps load
   * @effect-side-effects Read browser storage and abort the overview request on unmount.
   * @effect-why-not-loader The saved token is available only in the browser.
   */
  useEffect(() => {
    const value = readToken()
    if (value) void load(value)
    return () => request.current?.abort()
  }, [load])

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
        {connected && data ? (
          <ConnectedRow
            data={data}
            pending={pending}
            checkedAt={checkedAt}
            storageNote={storageNote}
            onRefresh={() => void load(token)}
            onDisconnect={disconnect}
          />
        ) : (
          <SignInForm
            token={token}
            setToken={(value) => {
              request.current?.abort()
              lastLoaded.current = null
              setRefreshing(false)
              setToken(value)
              setState({ kind: "empty" })
              restoredScope.current = null
              setRecovery(emptyRecovery)
              select(null)
            }}
            pending={pending}
            authFailed={authFailed}
            storageNote={storageNote}
            onConnect={() => void load(token)}
          />
        )}
        {connected && data && !bothFailed && (
          <div className="work-actions">
            <Button onPress={(event) => openConversation(`work-${crypto.randomUUID()}`, true, pressTarget(event))}>
              New conversation
            </Button>
            <RecoverRequests entries={recovery.entries} selected={selection?.key} open={openConversation} />
          </div>
        )}
        {selection && (
          <WorkPanel
            key={selection.key}
            token={token.trim()}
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
              ) : (
                conversations && (
                  <>
                    {!conversations.length ? (
                      <div className="empty-panel">
                        <h3>No conversations yet</h3>
                        <p>
                          Start a conversation here. Slack and API conversations also appear here.
                        </p>
                        <Button variant="outline" onPress={(event) => openConversation(`work-${crypto.randomUUID()}`, true, pressTarget(event))}>
                          Start a conversation
                        </Button>
                      </div>
                    ) : (
                      <>
                        <Field className="conversation-filter">
                          <FieldLabel htmlFor="conversation-filter">Find a conversation</FieldLabel>
                          <Input
                            id="conversation-filter"
                            type="search"
                            value={filter}
                            onChange={(event) => setFilter(event.target.value)}
                            placeholder="Filter by conversation key"
                          />
                        </Field>
                        <ul className="conversation-list">
                          {conversations
                            .filter((item) => item.key.toLowerCase().includes(filter.toLowerCase()))
                            .map((item) => (
                              <li key={item.key}>
                                <div>
                                  <strong>{item.key}</strong>
                                  <span>Last API activity {dateTime(item.lastSeenAt)}</span>
                                </div>
                                <Button
                                  variant="outline"
                                  onPress={(event) => openConversation(item.key, false, pressTarget(event))}
                                  aria-label={`Open conversation ${item.key}`}
                                >
                                  Open
                                </Button>
                              </li>
                            ))}
                        </ul>
                        {!conversations.some((item) =>
                          item.key.toLowerCase().includes(filter.toLowerCase())
                        ) && (
                          <p className="empty-panel" role="status">
                            No conversations match “{filter}”. Clear the search to see all
                            conversations.
                          </p>
                        )}
                        <p className="connection-note">
                          Open a conversation to see its queue, recent turns, and retained replies.
                        </p>
                      </>
                    )}
                  </>
                )
              )}
            </section>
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
