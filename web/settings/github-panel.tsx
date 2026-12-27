import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { Button, Field, FieldDescription, FieldLabel, Input, SecretInput, Status } from "@aboiteau/ui"
import type { GithubCodeConnection, GithubConnection } from "../../src/agent-github-contract"
import { githubCodePath, githubConnectionPath } from "../shared/contracts/agent-github-contract"
import { parseWorkspaceRepositoryURL } from "../shared/contracts/workspace-repository"
import { hasWorkspacePermission } from "../../src/workspace-permissions"
import { activeAgent, hasPendingWrites } from "../shared/agent-scope"
import { ApiError } from "../shared/api"
import { useSession } from "../shared/session"
import { agentApi } from "./agent-api"
import {
  checkAccess, checkCodeAccess, connectionFailure, returnMessage, startAuthorization, validated, validatedCode,
} from "./github-access"
import { GithubConsentPanel } from "./github-consent-panel"

export type GithubEdit = "app" | "token" | "disconnect" | "code" | "code-disconnect"
type Props = {
  disabled: boolean
  leaveBlocked: boolean
  edit?: GithubEdit
  onEdit(edit?: GithubEdit): void
  repository: string
}
type Action = "GET" | "PUT" | "DELETE" | "POST" | "PATCH" | "start"
type Mode = "metadata" | "code"
type Connection = { login: string; resource: string; expiresAt?: number; verifiedAt?: number }
const tokens = "https://github.com/settings/personal-access-tokens"
const applications = "https://github.com/settings/applications"
const metadataFailure = (cause: unknown) => connectionFailure(cause)
const codeFailure = (cause: unknown) => connectionFailure(cause, "code")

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

type BrokerOptions<T extends { revision: string }> = {
  path: string
  disabled: boolean
  leaveBlocked: boolean
  onEdit(edit?: GithubEdit): void
  validate(value: T): T
  check(expectedRevision: string): Promise<string>
  loadNotice?(hint: string, saved: T): string
  putNotice: string
  deleteNotice: string
  patchNotice?: string
  failure(cause: unknown): string
  start?(expectedRevision: string, fields: { repository: string }): Promise<string>
}

function useBrokerConnection<T extends { revision: string }>(options: BrokerOptions<T>) {
  const { disabled, leaveBlocked, path, validate, loadNotice, failure } = options
  const [saved, setSaved] = useState<T>()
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
    options.onEdit(next)
  }

  const load = useCallback(async (hint = "") => {
    if (lock.current) return
    lock.current = true
    opened.current = true
    setPending("GET")
    setNotice("")
    setError("")
    try {
      const result = validate(await agentApi<T>(path))
      setSaved(result)
      setNotice(loadNotice?.(hint, result) ?? "")
    } catch (cause) {
      setSaved(undefined)
      setError(failure(cause))
    } finally {
      lock.current = false
      setPending(undefined)
    }
  }, [path, validate, loadNotice, failure])
  useConnectionLink(load, opened)

  function fail(cause: unknown) {
    if (clearOnFailure(cause)) {
      setSaved(undefined)
      change()
    }
    setError(options.failure(cause))
  }

  async function startRun(expectedRevision: string, fields?: { repository?: string; token?: string }) {
    if (!fields?.repository || !options.start) throw new Error()
    const url = await options.start(expectedRevision, { repository: fields.repository })
    if (canLeave.current && !hasPendingWrites()) window.location.assign(url)
    else setError("Finish your other edits, then authorize again.")
  }

  async function run(method: Exclude<Action, "GET">, fields?: { repository?: string; token?: string; reviewEvidence?: boolean }) {
    if (lock.current || !saved) return
    lock.current = true
    setPending(method)
    setError("")
    setNotice("")
    try {
      if (method === "POST") return setNotice(await options.check(saved.revision))
      if (method === "start") return await startRun(saved.revision, fields)
      const body = { expectedRevision: saved.revision, ...fields }
      const result = validate(await agentApi<T>(path, { method, body }))
      setSaved(result)
      change()
      setNotice(method === "PUT" ? options.putNotice : method === "PATCH" ? options.patchNotice ?? options.putNotice : options.deleteNotice)
    } catch (cause) {
      fail(cause)
    } finally {
      lock.current = false
      setPending(undefined)
    }
  }
  return { saved, change, pending, error, notice, run, load }
}

function useConnection(props: Props) {
  return useBrokerConnection<GithubConnection>({
    path: githubConnectionPath, validate: validated, check: checkAccess,
    loadNotice: returnMessage, failure: metadataFailure,
    putNotice: "Connected. GitHub confirmed access to repository metadata.",
    deleteNotice: "Disconnected. Revoke access on GitHub if no longer needed.",
    onEdit: props.onEdit, disabled: props.disabled, leaveBlocked: props.leaveBlocked,
    start: (expectedRevision, { repository }) =>
      startAuthorization(expectedRevision, repository, window.location.origin, AbortSignal.timeout(20_000)),
  })
}

function useCodeConnection(props: Props) {
  return useBrokerConnection<GithubCodeConnection>({
    path: githubCodePath, validate: validatedCode, check: checkCodeAccess,
    failure: codeFailure,
    putNotice: "Connected. GitHub confirmed contents read/write access for this repository. Review evidence comments are off until you enable them.",
    deleteNotice: "Disconnected. Code and publish operations for this agent will refuse until reconnected.",
    patchNotice: "Review evidence comment preference saved.",
    onEdit: props.onEdit, disabled: props.disabled, leaveBlocked: props.leaveBlocked,
  })
}

type ConnectionState = {
  saved?: { revision: string; connection: Connection | null; app?: { installURL: string }; reviewEvidence?: boolean }
  pending?: Action
  error: string
  notice: string
  change(next?: GithubEdit): void
  load(hint?: string): Promise<void>
  run(method: Exclude<Action, "GET">, fields?: { repository?: string; token?: string; reviewEvidence?: boolean }): Promise<void>
}
type Editor = ConnectionState
type Control = { editor: Editor; blocked: boolean }

function AppInstructions({ url }: { url: string }) {
  return <div className="agent-suggestion">
    <h3 tabIndex={-1} ref={focusDetails}>Choose one repository</h3>
    <p><a href={url} target="_blank" rel="noopener noreferrer">Install or configure the GitHub App</a> in a new tab.
      Choose <strong>Only select repositories</strong> and pick the one you want to check.</p>
    <p>Return here, enter its URL and authorize on GitHub. Access lasts up to eight hours.</p>
  </div>
}

function TokenField({ blocked, mode }: { blocked: boolean; mode: Mode }) {
  const id = mode === "code" ? "github-code-credential" : "github-credential"
  return <Field>
    <FieldLabel htmlFor={id}>Fine-grained GitHub token</FieldLabel>
    <SecretInput name="credential" id={id} disabled={blocked} maxLength={211} required aria-describedby={id + "-hint"} />
    <FieldDescription id={id + "-hint"}>
      <a href={tokens + "/new"} target="_blank" rel="noopener noreferrer">Create a token on GitHub</a> for this repository only.
      {mode === "code"
        ? <> Choose an expiry and grant Repository permissions → Contents: Read and write (Metadata: Read is added automatically).
          To opt in to review evidence comments after connecting, also grant Issues: Read and write or Pull requests: Read and write.
          Aboiteau verifies write access, then stores the token encrypted in this agent’s vault. It is not shown to the assistant or workspace.</>
        : <> Choose an expiry and keep just Metadata (read). Aboiteau checks the account and repository, then saves the token in this agent’s vault.</>}
    </FieldDescription>
  </Field>
}

function submitLabel(app: boolean, replacing: boolean, mode: Mode) {
  if (app) return "Authorize GitHub"
  if (mode === "code") return replacing ? "Confirm code access replacement" : "Verify and connect code access"
  return replacing ? "Confirm replacement" : "Verify and connect"
}

function submitRepository({ editor, input, form, app, mode }: {
  editor: Editor; input: HTMLInputElement; form: HTMLFormElement; app: boolean; mode: Mode
}) {
  try {
    const repository = parseWorkspaceRepositoryURL(input.value.trim())
    if (app) return void editor.run("start", { repository })
    const secret = form.querySelector<HTMLInputElement>(mode === "code" ? "#github-code-credential" : "#github-credential")
    if (!secret) return
    const token = secret.value.trim()
    secret.value = ""
    void editor.run("PUT", { repository, token })
  } catch {
    input.setCustomValidity("Use a repository URL like https://github.com/owner/repo.")
    input.reportValidity()
  }
}

function connectFields(editor: Editor, props: Props, mode: Mode) {
  const connection = editor.saved?.connection
  const repository = connection ? "https://github.com/" + connection.resource : props.repository
  const app = mode === "metadata" && props.edit === "app" ? editor.saved?.app : undefined
  const wait = !!app && props.leaveBlocked
  const pending = editor.pending === (app ? "start" : "PUT")
  return { connection, repository, app, pending, wait }
}

function targetId(mode: Mode) {
  return mode === "code" ? "github-code-target" : "github-target"
}

function targetLabel(mode: Mode) {
  return mode === "code" ? "Repository for code and publish access" : "Repository to check"
}

function replacementCopy(mode: Mode, connection: Connection) {
  return "Connecting replaces the saved " + (mode === "code" ? "code and publish" : "metadata") +
    " access for " + connection.resource + " on this agent."
}

function Connect({ props, blocked, editor, mode }: Control & { props: Props; mode: Mode }) {
  const input = useRef<HTMLInputElement>(null)
  const { connection, repository, app, pending, wait } = connectFields(editor, props, mode)
  const id = targetId(mode)
  return <form className="agent-name-form" autoComplete="off" onSubmit={event => {
    event.preventDefault()
    if (blocked || wait || !input.current) return
    submitRepository({ editor, input: input.current, form: event.currentTarget, app: !!app, mode })
  }}>
    {app && <AppInstructions url={app.installURL} />}
    <Field>
      <FieldLabel htmlFor={id}>{targetLabel(mode)}</FieldLabel>
      <Input ref={input} id={id} type="url" placeholder="https://github.com/owner/repo"
        autoComplete="off" required disabled={blocked} defaultValue={repository} maxLength={256}
        onInput={event => event.currentTarget.setCustomValidity("")} autoCapitalize="none" spellCheck={false} />
    </Field>
    {!app && <TokenField blocked={blocked} mode={mode} />}
    {connection && <p>{replacementCopy(mode, connection)}</p>}
    {wait && <p role="status">Save or discard other edits before leaving Settings for GitHub.</p>}
    <div className="agent-name-actions">
      <Button type="submit" size="sm" pending={pending}
        pendingLabel={app ? "Opening GitHub…" : "Checking…"} isDisabled={blocked || wait}>
        {submitLabel(!!app, !!connection, mode)}
      </Button>
      <Button type="button" variant="ghost" size="sm" onPress={() => editor.change()} isDisabled={blocked}>Cancel</Button>
    </div>
  </form>
}

function Disconnect({ editor, blocked, mode }: Control & { mode: Mode }) {
  const later = mode === "code"
    ? " Later clone, sync, publish, GitHub Actions, review operations and evidence comments for this agent will refuse until another credential is connected. A check already sent may finish. This leaves the token on GitHub in place."
    : " New checks will stop. A check already sent may finish. This leaves the grant on GitHub in place."
  return <>
    <p>Disconnect <code>{editor.saved?.connection?.resource}</code> from this agent?{later}</p>
    <div className="agent-name-actions">
      <Button size="sm" variant="destructive" pending={editor.pending === "DELETE"} pendingLabel="Disconnecting…" isDisabled={blocked}
        onPress={() => void editor.run("DELETE")}>Confirm disconnect</Button>
      <Button size="sm" variant="ghost" isDisabled={blocked} onPress={() => editor.change()}>Cancel</Button>
    </div>
  </>
}

function CodeConnectAction({ editor, blocked }: Control) {
  const connected = Boolean(editor.saved?.connection)
  return <Button size="sm" variant="outline" isDisabled={blocked} onPress={() => editor.change("code")}>
    {connected ? "Replace code access" : "Connect code access"}
  </Button>
}

function MetadataConnectActions({ editor, blocked, expired }: Control & { expired: boolean }) {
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

function ConnectActions({ editor, blocked, expired, mode }: Control & { expired: boolean; mode: Mode }) {
  return mode === "code"
    ? <CodeConnectAction editor={editor} blocked={blocked} />
    : <MetadataConnectActions editor={editor} blocked={blocked} expired={expired} />
}

function CheckAction({ blocked, editor, expired, mode }: Control & { expired: boolean; mode: Mode }) {
  if (!editor.saved?.connection || expired) return null
  return <Button size="sm" pending={editor.pending === "POST"} pendingLabel="Checking…" isDisabled={blocked}
    onPress={() => void editor.run("POST")}>{mode === "code" ? "Check code and publish access" : "Check repository access"}</Button>
}

function DisconnectAction({ blocked, editor, mode }: Control & { mode: Mode }) {
  if (!editor.saved?.connection) return null
  return <Button size="sm" variant="outline" isDisabled={blocked}
    onPress={() => editor.change(mode === "code" ? "code-disconnect" : "disconnect")}>
    {mode === "code" ? "Disconnect code access" : "Disconnect GitHub"}</Button>
}

function EvidenceAction({ blocked, editor, mode }: Control & { mode: Mode }) {
  const saved = editor.saved
  if (mode !== "code" || !saved?.connection) return null
  const enabled = saved.reviewEvidence === true
  return <Button size="sm" variant="outline" pending={editor.pending === "PATCH"} pendingLabel="Saving…"
    isDisabled={blocked} onPress={() => void editor.run("PATCH", { reviewEvidence: !enabled })}>
    {enabled ? "Disable evidence comments" : "Enable evidence comments"}</Button>
}

function refreshLabel(mode: Mode, saved: boolean) {
  if (mode === "code") return saved ? "Refresh code connection" : "View code access"
  return saved ? "Refresh connection" : "View GitHub connection"
}

function RefreshAction({ blocked, editor, mode }: Control & { mode: Mode }) {
  return <Button size="sm" variant={editor.saved ? "ghost" : "outline"} pending={editor.pending === "GET"} pendingLabel="Loading…" isDisabled={blocked}
    onPress={() => void editor.load()}>{refreshLabel(mode, Boolean(editor.saved))}</Button>
}

function Actions({ blocked, editor, expired, mode }: Control & { expired: boolean; mode: Mode }) {
  return <div className="agent-name-actions">
    <CheckAction blocked={blocked} editor={editor} expired={expired} mode={mode} />
    <EvidenceAction blocked={blocked} editor={editor} mode={mode} />
    <ConnectActions editor={editor} blocked={blocked} expired={expired} mode={mode} />
    <DisconnectAction blocked={blocked} editor={editor} mode={mode} />
    <RefreshAction blocked={blocked} editor={editor} mode={mode} />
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

function SavedStatus({ saved }: { saved: NonNullable<ConnectionState["saved"]> }) {
  const { connection } = saved
  if (!connection) return <p role="status" ref={showSection}>{saved.app ? "No GitHub connection saved." :
    "GitHub App authorization isn’t configured here. You can connect a fine-grained token instead."}</p>
  return <div className="agent-name-heading" ref={showSection}>
    <p role="status">Saved for <strong>@{connection.login}</strong> · <code>{connection.resource}</code></p>
    <a href={connection.expiresAt ? applications : tokens} target="_blank" rel="noopener noreferrer">Manage access on GitHub</a>
  </div>
}

function CodeStatus({ saved }: { saved: NonNullable<ConnectionState["saved"]> }) {
  const { connection } = saved
  if (!connection) return <p role="status" ref={showSection}>No code and publish credential saved for this agent.</p>
  return <div className="agent-name-heading" ref={showSection}>
    <p role="status">Code and publish access for <strong>@{connection.login}</strong> · <code>{connection.resource}</code>
      {connection.verifiedAt ? <> · verified {new Date(connection.verifiedAt).toLocaleString()}</> : null}</p>
    <Status tone="neutral">Contents read/write</Status>
    <Status tone={saved.reviewEvidence ? "warning" : "neutral"}>Evidence comments {saved.reviewEvidence ? "on" : "off"}</Status>
    <a href={tokens} target="_blank" rel="noopener noreferrer">Manage token on GitHub</a>
  </div>
}

function AppStatus({ expired, expiry }: { expired: boolean; expiry: number }) {
  return <div className="agent-name-heading">
      <Status tone={expired ? "warning" : "neutral"}>GitHub App · {expired ? "Expired" : "Metadata only"}</Status>
      <p>{expired ? "Expired" : "Expires"} {new Date(expiry).toLocaleString()}</p>
    </div>
}

function isMetadataEdit(edit?: GithubEdit) {
  return edit === "app" || edit === "token" || edit === "disconnect"
}

function Controls({ editor, blocked, props, expired }: Control & { props: Props; expired: boolean }) {
  if (!isMetadataEdit(props.edit)) return <Actions editor={editor} blocked={blocked} expired={expired} mode="metadata" />
  if (props.edit === "disconnect") return <Disconnect editor={editor} blocked={blocked} mode="metadata" />
  return <Connect editor={editor} blocked={blocked} props={props} mode="metadata" />
}

function CodeControls({ editor, blocked, props }: Control & { props: Props }) {
  if (props.edit === "code-disconnect") return <Disconnect editor={editor} blocked={blocked} mode="code" />
  if (props.edit === "code") return <Connect editor={editor} blocked={blocked} props={props} mode="code" />
  return <Actions editor={editor} blocked={blocked} expired={false} mode="code" />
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

function MetadataSection({ props, name }: { props: Props; name: string }) {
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
    {editor.saved?.inspectionApprovals === true &&
      <GithubConsentPanel key={editor.saved.revision + ":" + String(editor.saved.inspectionPaused === true)}
        disabled={blocked} name={name} paused={editor.saved.inspectionPaused === true} />}
  </div>
}

function CodeSection({ props, name }: { props: Props; name: string }) {
  const code = useCodeConnection(props)
  const blocked = props.disabled || !!code.pending
  return <div className="agent-name">
    <h3>Code and publish access</h3>
    <p>Workspace checkout, sync, draft pull requests, GitHub Actions and review automation use a separate fine-grained
      credential for <strong>{name}</strong>. Metadata access above does not grant code or publish access.</p>
    <p>Review evidence comments are off by default. When enabled, Aboiteau posts one revision-bound evidence comment on
      the pull request using this token. The token must also grant Issues: Read and write or Pull requests: Read and
      write. Comments are visible to repository readers and remain on GitHub until edited or deleted. Draft publication
      still succeeds if evidence delivery is disabled, fails or is rate limited.</p>
    {code.saved && <CodeStatus saved={code.saved} />}
    {code.notice && <p role="status" tabIndex={-1} ref={focusDetails}>{code.notice}</p>}
    {code.error && <p role="alert" ref={showError} tabIndex={-1}>{code.error}</p>}
    <CodeControls editor={code} blocked={blocked} props={props} />
  </div>
}

function Panel({ props, name }: { props: Props; name: string }) {
  return <>
    <MetadataSection props={props} name={name} />
    <CodeSection props={props} name={name} />
  </>
}

export function isCodeGithubEdit(edit?: GithubEdit) {
  return edit === "code" || edit === "code-disconnect"
}
