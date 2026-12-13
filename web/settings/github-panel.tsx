import { useRef, useState } from "react"
import { Button, Field, FieldDescription, FieldLabel, Input, SecretInput } from "@aboiteau/ui"
import { githubConnectionPath, type GithubConnection } from "../../src/agent-github-contract"
import { parseWorkspaceRepositoryURL } from "../../src/workspace-repository"
import { hasWorkspacePermission } from "../../src/workspace-permissions"
import { activeAgent } from "../shared/agent-scope"
import { ApiError } from "../shared/api"
import { useSession } from "../shared/session"
import { agentApi } from "./agent-api"

type Props = { disabled: boolean; onDirtyChange(value: boolean): void; repository: string }
type Action = "GET" | "PUT" | "DELETE" | "POST"
type Edit = "PUT" | "DELETE"
const tokens = "https://github.com/settings/personal-access-tokens"

function failure(error: unknown) {
  if (error instanceof ApiError) {
    switch (error.status) {
      case 400: return "Check the GitHub URL and enter a fine-grained token."
      case 403: return "Only an active workspace owner can use this connection."
      case 409: return "The connection or your access changed. Refresh the connection before continuing."
      case 422: return "GitHub rejected the token. Check that it hasn’t expired or been revoked."
      case 424: return "GitHub couldn’t confirm access. Check the repository and token permissions."
      case 429: return "GitHub rate limit reached. Wait before trying again."
    }
  }
  return "Couldn’t confirm the result. Check the saved connection before trying again."
}

function validated(value: GithubConnection) {
  if (!value || !value.revision || value.connection === undefined) throw new Error()
  if (value.connection && (!/^[a-z0-9_-]{1,39}$/i.test(value.connection.login) ||
    parseWorkspaceRepositoryURL("https://github.com/" + value.connection.resource) !== "https://github.com/" + value.connection.resource)) throw new Error()
  return value
}

async function checkAccess(body: object, revision?: string) {
  const check = await agentApi<{ revision: string; accessible: boolean }>(githubConnectionPath, { method: "POST", body })
  if (check.revision !== revision || check.accessible !== true) throw new Error()
  return "GitHub returned repository metadata. This check doesn’t verify push access."
}

function clearOnFailure(cause: unknown) {
  return !(cause instanceof ApiError) || ![400, 422, 424, 429].includes(cause.status)
}

function completion(method: Action) {
  if (method === "PUT") return "Connected. GitHub confirmed access to repository metadata."
  if (method === "DELETE") return "Disconnected. Revoke the token on GitHub if you no longer use it."
  return ""
}

function useConnection({ onDirtyChange }: Props) {
  const [saved, setSaved] = useState<GithubConnection>()
  const [edit, setEdit] = useState<Edit>()
  const [pending, setPending] = useState<Action>()
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const lock = useRef(false)

  function change(next?: Edit) {
    setError("")
    setNotice("")
    setEdit(next)
    onDirtyChange(!!next)
  }

  async function run(method: Action, fields?: { repository: string; token: string }) {
    if (lock.current) return
    lock.current = true
    setPending(method)
    setError("")
    setNotice("")
    const expectedRevision = saved?.revision
    const body = method === "GET" ? undefined : { expectedRevision, ...fields }
    try {
      if (method === "POST" && body) return setNotice(await checkAccess(body, expectedRevision))
      const result = validated(await agentApi<GithubConnection>(githubConnectionPath, { method, body }))
      setSaved(result)
      change()
      setNotice(completion(method))
    } catch (cause) {
      if (clearOnFailure(cause)) {
        setSaved(undefined)
        change()
      }
      setError(failure(cause))
    } finally {
      lock.current = false
      setPending(undefined)
    }
  }
  return { saved, edit, change, pending, error, notice, run }
}

type Editor = ReturnType<typeof useConnection>
type Control = { editor: Editor; blocked: boolean }

function Connect({ repository, blocked, editor }: Control & { repository: string }) {
  const secret = useRef<HTMLInputElement>(null)
  const target = useRef<HTMLInputElement>(null)
  const replacing = !!editor.saved?.connection
  return <form className="agent-name-form" autoComplete="off" onSubmit={event => {
    event.preventDefault()
    if (blocked || !secret.current || !target.current) return
    const token = secret.current.value.trim()
    secret.current.value = ""
    void editor.run("PUT", { repository: target.current.value.trim(), token })
  }}>
    <Field>
      <FieldLabel htmlFor="github-target">Repository to check</FieldLabel>
      <Input id="github-target" ref={target} type="url" placeholder="https://github.com/owner/repo"
        autoComplete="off" required disabled={blocked} defaultValue={repository} maxLength={256} />
    </Field>
    <Field>
      <FieldLabel htmlFor="github-credential">Fine-grained GitHub token</FieldLabel>
      <SecretInput id="github-credential" ref={secret}
        disabled={blocked} maxLength={211} required aria-describedby="github-hint" />
      <FieldDescription id="github-hint">
        <a href={tokens + "/new"} target="_blank" rel="noopener noreferrer">Create a token on GitHub</a> for this repository only.
        Choose an expiry and keep just Metadata (read). Aboiteau checks the account and repository, then saves the token in this agent’s vault.
      </FieldDescription>
    </Field>
    {replacing && <p>Replacing the connection immediately removes the previous token from this agent.</p>}
    <div className="agent-name-actions">
      <Button type="submit" size="sm" pending={editor.pending === "PUT"} pendingLabel="Checking…" isDisabled={blocked}>
        {replacing ? "Confirm replacement" : "Verify and connect"}
      </Button>
      <Button type="button" variant="ghost" size="sm" onPress={() => editor.change()} isDisabled={blocked}>Cancel</Button>
    </div>
  </form>
}

function Actions({ blocked, editor }: Control) {
  const { saved, edit, pending, change, run } = editor
  if (edit === "DELETE") return <>
    <p>Disconnect this agent from GitHub? New checks will stop. A check already sent may finish.
      The token remains valid on GitHub until you revoke it there.</p>
    <div className="agent-name-actions">
      <Button size="sm" variant="destructive" pending={pending === "DELETE"} pendingLabel="Disconnecting…" isDisabled={blocked}
        onPress={() => void run("DELETE")}>Confirm disconnect</Button>
      <Button size="sm" variant="ghost" isDisabled={blocked} onPress={() => change()}>Cancel</Button>
    </div>
  </>
  return <div className="agent-name-actions">
    {saved?.connection && <Button size="sm" pending={pending === "POST"} pendingLabel="Checking…" isDisabled={blocked}
      onPress={() => void run("POST")}>Check repository access</Button>}
    {saved && <Button size="sm" variant="outline" isDisabled={blocked} onPress={() => change("PUT")}>
      {saved.connection ? "Replace connection" : "Connect GitHub"}
    </Button>}
    {saved?.connection && <Button size="sm" variant="outline" isDisabled={blocked} onPress={() => change("DELETE")}>Disconnect GitHub</Button>}
    <Button size="sm" variant={saved ? "ghost" : "outline"} pending={pending === "GET"} pendingLabel="Loading…" isDisabled={blocked}
      onPress={() => void run("GET")}>{saved ? "Refresh connection" : "View GitHub connection"}</Button>
  </div>
}

export function GithubPanel(props: Props) {
  const session = useSession()
  const agent = session.status === "signed-in" ? activeAgent(session.session) : undefined
  const editor = useConnection(props)
  if (!agent || !hasWorkspacePermission(agent.role, "github.read")) return <p>Workspace owners manage GitHub access for this agent.</p>
  return <Panel editor={editor} props={props} name={agent.name} />
}

function showError(node: HTMLParagraphElement | null) {
  node?.focus({ preventScroll: true })
  node?.scrollIntoView({ block: "center", behavior: "instant" })
}

function Panel({ editor, props, name }: { editor: Editor; props: Props; name: string }) {
  const blocked = props.disabled || !!editor.pending
  const connection = editor.saved?.connection
  const repository = connection ? "https://github.com/" + connection.resource : props.repository
  return <div className="agent-name">
    <p>Owners can check one repository for <strong>{name}</strong>. This read-only connection is separate from signing in,
      cloning code and publishing pull requests.</p>
    {editor.saved && <p role="status">{connection ? <>Saved for <strong>@{connection.login}</strong> · <code>{connection.resource}</code></>
      : "No GitHub connection saved."}</p>}
    {editor.edit === "PUT" ? <Connect editor={editor} blocked={blocked} repository={repository} /> : <Actions editor={editor} blocked={blocked} />}
    {editor.error && <p role="alert" ref={showError} tabIndex={-1}>{editor.error}</p>}
    {editor.notice && <p role="status">{editor.notice}</p>}
    <a href={tokens} target="_blank" rel="noopener noreferrer">Manage or revoke tokens on GitHub</a>
  </div>
}
