import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { Button, Field, FieldDescription, FieldLabel, Input, SecretInput, Status } from "@aboiteau/ui"
import { githubConnectionPath, type GithubConnection } from "../../src/agent-github-contract"
import { parseWorkspaceRepositoryURL } from "../../src/workspace-repository"
import { hasWorkspacePermission } from "../../src/workspace-permissions"
import { activeAgent, hasPendingWrites } from "../shared/agent-scope"
import { ApiError } from "../shared/api"
import { useSession } from "../shared/session"
import { agentApi } from "./agent-api"
import { checkAccess, connectionFailure, returnMessage, startAuthorization, validated } from "./github-access"

export type GithubEdit = "app" | "token" | "disconnect"
type Props = {
  disabled: boolean
  leaveBlocked: boolean
  edit?: GithubEdit
  onEdit(edit?: GithubEdit): void
  repository: string
}
type Action = "GET" | "PUT" | "DELETE" | "POST" | "start"
const tokens = "https://github.com/settings/personal-access-tokens"
const applications = "https://github.com/settings/applications"

function clearOnFailure(cause: unknown) {
  return !(cause instanceof ApiError) || ![400, 422, 424, 429].includes(cause.status)
}

function useConnectionLink(load: (hint?: string) => Promise<void>, opened: { current: boolean }) {
  /**
   * @effect Resolve a direct Settings link or a GitHub return against the active owner.
   * @effect-deps load, opened
   * @effect-side-effects Consume a one-time URL hint and read the actual connection.
   * @effect-why-not-loader Only the verified, scoped owner can read this metadata.
   */
  useEffect(() => {
    function openSection() {
      if (!opened.current && window.location.hash === "#github") void load()
    }
    window.addEventListener("hashchange", openSection)
    const url = new URL(window.location.href)
    const hint = url.searchParams.get("github")
    if (hint !== null) {
      url.searchParams.delete("github")
      window.history.replaceState(window.history.state, "", url)
    }
    if (url.hash === "#github") void load(hint ?? "")
    return () => window.removeEventListener("hashchange", openSection)
  }, [load, opened])
}

function useConnection({ onEdit, leaveBlocked, disabled }: Props) {
  const [saved, setSaved] = useState<GithubConnection>()
  const [pending, setPending] = useState<Action>()
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const lock = useRef(false)
  const opened = useRef(false)
  const canLeave = useRef(false)
  /**
   * @effect Recheck navigation safety when a pending authorization resolves.
   * @effect-deps disabled, leaveBlocked
   * @effect-side-effects Invalidate the navigation guard on account change or unmount.
   * @effect-why-not-loader Another settings draft can open during a request.
   */
  useLayoutEffect(() => {
    canLeave.current = !disabled && !leaveBlocked
    return () => { canLeave.current = false }
  }, [disabled, leaveBlocked])

  function change(next?: GithubEdit) {
    setError("")
    setNotice("")
    onEdit(next)
  }

  const load = useCallback(async (hint = "") => {
    if (lock.current) return
    lock.current = true
    opened.current = true
    setPending("GET")
    setNotice("")
    setError("")
    try {
      const result = validated(await agentApi<GithubConnection>(githubConnectionPath))
      setSaved(result)
      setNotice(returnMessage(hint, result))
    } catch (cause) {
      setSaved(undefined)
      setError(connectionFailure(cause))
    } finally {
      lock.current = false
      setPending(undefined)
    }
  }, [])
  useConnectionLink(load, opened)

  async function authorize(expectedRevision: string, repository: string) {
    const url = await startAuthorization(expectedRevision, repository, window.location.origin, AbortSignal.timeout(20_000))
    if (canLeave.current && !hasPendingWrites()) window.location.assign(url)
    else setError("Finish your other edits, then authorize again.")
  }

  async function run(method: Exclude<Action, "GET">, fields?: { repository: string; token?: string }) {
    if (lock.current || !saved) return
    lock.current = true
    setPending(method)
    setError("")
    setNotice("")
    const expectedRevision = saved.revision
    try {
      if (method === "POST") return setNotice(await checkAccess(expectedRevision))
      if (method === "start") {
        if (!fields) throw new Error()
        return await authorize(expectedRevision, fields.repository)
      }
      const body = { expectedRevision, ...fields }
      const result = validated(await agentApi<GithubConnection>(githubConnectionPath, { method, body }))
      setSaved(result)
      change()
      setNotice(method === "PUT" ? "Connected. GitHub confirmed access to repository metadata." : "Disconnected. Revoke access on GitHub if no longer needed.")
    } catch (cause) {
      if (clearOnFailure(cause)) {
        setSaved(undefined)
        change()
      }
      setError(connectionFailure(cause))
    } finally {
      lock.current = false
      setPending(undefined)
    }
  }
  return { saved, change, pending, error, notice, run, load }
}

type Editor = ReturnType<typeof useConnection>
type Control = { editor: Editor; blocked: boolean }

function AppInstructions({ url }: { url: string }) {
  return <div className="agent-suggestion">
    <h3 tabIndex={-1} ref={focusDetails}>Choose one repository</h3>
    <p><a href={url} target="_blank" rel="noopener noreferrer">Install or configure the GitHub App</a> in a new tab.
      Choose <strong>Only select repositories</strong> and pick the one you want to check.</p>
    <p>Return here, enter its URL and authorize on GitHub. Access lasts up to eight hours.</p>
  </div>
}

function TokenField({ blocked }: { blocked: boolean }) {
  return <Field>
    <FieldLabel htmlFor="github-credential">Fine-grained GitHub token</FieldLabel>
    <SecretInput name="credential" id="github-credential" disabled={blocked} maxLength={211} required aria-describedby="github-hint" />
    <FieldDescription id="github-hint">
      <a href={tokens + "/new"} target="_blank" rel="noopener noreferrer">Create a token on GitHub</a> for this repository only.
      Choose an expiry and keep just Metadata (read). Aboiteau checks the account and repository, then saves the token in this agent’s vault.
    </FieldDescription>
  </Field>
}

function submitLabel(app: boolean, replacing: boolean) {
  if (app) return "Authorize GitHub"
  return replacing ? "Confirm replacement" : "Verify and connect"
}

function submitRepository(editor: Editor, input: HTMLInputElement, form: HTMLFormElement, app: boolean) {
  try {
    const repository = parseWorkspaceRepositoryURL(input.value.trim())
    if (app) return void editor.run("start", { repository })
    const secret = form.querySelector<HTMLInputElement>("#github-credential")
    if (!secret) return
    const token = secret.value.trim()
    secret.value = ""
    void editor.run("PUT", { repository, token })
  } catch {
    input.setCustomValidity("Use a repository URL like https://github.com/owner/repo.")
    input.reportValidity()
  }
}

function connectFields(editor: Editor, props: Props) {
  const connection = editor.saved?.connection
  const repository = connection ? "https://github.com/" + connection.resource : props.repository
  const app = props.edit === "app" ? editor.saved?.app : undefined
  const wait = !!app && props.leaveBlocked
  const pending = editor.pending === (app ? "start" : "PUT")
  return { connection, repository, app, pending, wait }
}

function Connect({ props, blocked, editor }: Control & { props: Props }) {
  const target = useRef<HTMLInputElement>(null)
  const { connection, repository, app, pending, wait } = connectFields(editor, props)
  return <form className="agent-name-form" autoComplete="off" onSubmit={event => {
    event.preventDefault()
    if (blocked || wait || !target.current) return
    submitRepository(editor, target.current, event.currentTarget, !!app)
  }}>
    {app && <AppInstructions url={app.installURL} />}
    <Field>
      <FieldLabel htmlFor="github-target">Repository to check</FieldLabel>
      <Input ref={target} id="github-target" type="url" placeholder="https://github.com/owner/repo"
        autoComplete="off" required disabled={blocked} defaultValue={repository} maxLength={256}
        onInput={event => event.currentTarget.setCustomValidity("")} autoCapitalize="none" spellCheck={false} />
    </Field>
    {!app && <TokenField blocked={blocked} />}
    {connection && <p>Connecting replaces the saved access for <code>{connection.resource}</code> on this agent.</p>}
    {wait && <p role="status">Save or discard other edits before leaving Settings for GitHub.</p>}
    <div className="agent-name-actions">
      <Button type="submit" size="sm" pending={pending}
        pendingLabel={app ? "Opening GitHub…" : "Checking…"} isDisabled={blocked || wait}>
        {submitLabel(!!app, !!connection)}
      </Button>
      <Button type="button" variant="ghost" size="sm" onPress={() => editor.change()} isDisabled={blocked}>Cancel</Button>
    </div>
  </form>
}

function Disconnect({ editor, blocked }: Control) {
  return <>
    <p>Disconnect <code>{editor.saved?.connection?.resource}</code> from this agent? New checks will stop.
      A check already sent may finish. This leaves the grant on GitHub in place.</p>
    <div className="agent-name-actions">
      <Button size="sm" variant="destructive" pending={editor.pending === "DELETE"} pendingLabel="Disconnecting…" isDisabled={blocked}
        onPress={() => void editor.run("DELETE")}>Confirm disconnect</Button>
      <Button size="sm" variant="ghost" isDisabled={blocked} onPress={() => editor.change()}>Cancel</Button>
    </div>
  </>
}

function ConnectActions({ editor, blocked, expired }: Control & { expired: boolean }) {
  const { saved, change } = editor
  if (!saved) return null
  const connected = saved.connection
  return <>
    {saved.app && <Button size="sm" variant={connected && !expired ? "outline" : "default"} isDisabled={blocked} onPress={() => change("app")}>
      {expired ? "Reconnect with GitHub" : connected ? "Replace with GitHub App" : "Connect with GitHub"}
    </Button>}
    <Button size="sm" variant="outline" isDisabled={blocked} onPress={() => change("token")}>
      {saved.app ? "Use a fine-grained token" : connected ? "Replace connection" : "Connect GitHub"}
    </Button>
  </>
}

function Actions({ blocked, editor, expired }: Control & { expired: boolean }) {
  const { saved, pending, change, run, load } = editor
  const connected = saved?.connection
  return <div className="agent-name-actions">
    {connected && !expired && <Button size="sm" pending={pending === "POST"} pendingLabel="Checking…" isDisabled={blocked}
      onPress={() => void run("POST")}>Check repository access</Button>}
    <ConnectActions editor={editor} blocked={blocked} expired={expired} />
    {connected && <Button size="sm" variant="outline" isDisabled={blocked} onPress={() => change("disconnect")}>Disconnect GitHub</Button>}
    <Button size="sm" variant={saved ? "ghost" : "outline"} pending={pending === "GET"} pendingLabel="Loading…" isDisabled={blocked}
      onPress={() => void load()}>{saved ? "Refresh connection" : "View GitHub connection"}</Button>
  </div>
}

export function GithubPanel(props: Props) {
  const session = useSession()
  const agent = session.status === "signed-in" ? activeAgent(session.session) : undefined
  if (!agent || !hasWorkspacePermission(agent.role, "github.read")) return <p>Workspace owners manage GitHub access for this agent.</p>
  return <Panel props={props} name={agent.name} />
}

function showSection(node: HTMLElement | null) {
  node?.closest("#github")?.scrollIntoView({ block: "start", behavior: "instant" })
}

function focusDetails(node: HTMLElement | null) {
  node?.focus({ preventScroll: true })
  showSection(node)
}

function showError(node: HTMLParagraphElement | null) {
  node?.focus({ preventScroll: true })
  node?.scrollIntoView({ block: "center", behavior: "instant" })
}

function SavedStatus({ saved }: { saved: GithubConnection }) {
  const { connection } = saved
  if (!connection) return <p role="status" ref={showSection}>{saved.app ? "No GitHub connection saved." :
    "GitHub App authorization isn’t configured here. You can connect a fine-grained token instead."}</p>
  return <div className="agent-name-heading" ref={showSection}>
    <p role="status">Saved for <strong>@{connection.login}</strong> · <code>{connection.resource}</code></p>
    <a href={connection.expiresAt ? applications : tokens} target="_blank" rel="noopener noreferrer">Manage access on GitHub</a>
  </div>
}

function AppStatus({ expired, expiry }: { expired: boolean; expiry: number }) {
  return <div className="agent-name-heading">
      <Status tone={expired ? "warning" : "neutral"}>GitHub App · {expired ? "Expired" : "Metadata only"}</Status>
      <p>{expired ? "Expired" : "Expires"} {new Date(expiry).toLocaleString()}</p>
    </div>
}

function Controls({ editor, blocked, props, expired }: Control & { props: Props; expired: boolean }) {
  if (props.edit === "disconnect") return <Disconnect editor={editor} blocked={blocked} />
  if (props.edit) return <Connect editor={editor} blocked={blocked} props={props} />
  return <Actions editor={editor} blocked={blocked} expired={expired} />
}

function useExpired(expiry?: number) {
  const [, setCheckedAt] = useState(0)
  /**
   * @effect Update the expiry label even when the panel stays open.
   * @effect-deps expiry
   * @effect-side-effects Schedule one render and clear it when the connection changes.
   * @effect-why-not-loader Expiry can pass independently of requests.
   */
  useEffect(() => {
    if (!expiry || expiry <= Date.now()) return
    const timer = setTimeout(() => setCheckedAt(Date.now()), Math.min(2_147_483_647, expiry - Date.now()))
    return () => clearTimeout(timer)
  }, [expiry])
  return (expiry ?? Infinity) <= Date.now()
}

function Panel({ props, name }: { props: Props; name: string }) {
  const editor = useConnection(props)
  const blocked = props.disabled || !!editor.pending
  const connection = editor.saved?.connection
  const expiry = connection?.expiresAt
  const expired = useExpired(expiry)
  return <div className="agent-name">
    <p>Check one repository’s metadata for <strong>{name}</strong>. This connection can’t read code, push changes
      or run tasks. Your Aboiteau sign-in stays the same.</p>
    {editor.saved && <SavedStatus saved={editor.saved} />}
    {expiry && <AppStatus expiry={expiry} expired={expired} />}
    {editor.notice && <p role="status" tabIndex={-1} ref={focusDetails}>{editor.notice}</p>}
    {editor.error && <p role="alert" ref={showError} tabIndex={-1}>{editor.error}</p>}
    <Controls editor={editor} blocked={blocked} props={props} expired={expired} />
  </div>
}
