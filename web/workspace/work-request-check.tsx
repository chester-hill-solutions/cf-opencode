import { useId, useRef, useState } from "react"
import { Button, Field, FieldError, FieldLabel, Input } from "@aboiteau/ui"
import { DEFAULT_WORKSPACE_CHECK_ARGV, parseWorkspaceCheckArgv, parseWorkspaceCheckIntent } from "../shared/contracts/workspace-check"
import { parseWorkspaceCheckExecution } from "../shared/contracts/workspace-check-dispatch"
import type { BrowserWorkspaceCheckRequest } from "../../src/workspace-check-request"
import { WORKSPACE_CHECK_REQUEST_PATH } from "../shared/contracts/workspace-check-request"
import { api, ApiError } from "../shared/api"
import { conversationPath, errorMessage } from "./work-data"

type Selection = { bindingID: string; commit: string; tree: string }
type ResponseBody = { workspaceCheck: unknown; execution: unknown }
const defaultCommand = JSON.stringify(DEFAULT_WORKSPACE_CHECK_ARGV)

function parseCommand(value: string): string[] {
  let raw: unknown
  try { raw = JSON.parse(value) } catch {
    throw new Error("Use a JSON argv array such as [\"bun\",\"--no-env-file\",\"--no-install\",\"test\"].")
  }
  try { return parseWorkspaceCheckArgv(raw) } catch {
    throw new Error("Use a bounded JSON argv array with a non-option executable, such as [\"bun\",\"--no-env-file\",\"--no-install\",\"test\"].")
  }
}

function progressMessage(status: string): string {
  if (status === "queued") return "Check request queued for the observed commit and tree. Refresh Review to follow collector progress."
  if (status === "claimed") return "Check claimed by the trusted collector. No result is recorded until a verified receipt exists."
  if (status === "completed") return "Check has a retained receipt for this revision. Review shows its recorded result."
  return "Check request accepted. Refresh Review to follow collector progress."
}

function responseError(cause: unknown): string {
  return cause instanceof ApiError ? cause.message : errorMessage(cause)
}

function assertExactResponse(response: ResponseBody, selection: Selection, argv: string[]): string {
  const intent = parseWorkspaceCheckIntent(response.workspaceCheck)
  const execution = parseWorkspaceCheckExecution(response.execution)
  if (intent.requestID !== execution.requestID || intent.binding.bindingID !== selection.bindingID ||
    intent.commitOID !== selection.commit || intent.source?.treeOID !== selection.tree ||
    JSON.stringify(intent.argv) !== JSON.stringify(argv) || intent.target !== undefined) {
    throw new Error("The server returned a check request for another revision. Refresh Review and try again.")
  }
  return execution.status
}

function requestKey(attempt: { current: { fingerprint: string; idempotencyKey: string } | null }, fingerprint: string): string {
  if (attempt.current?.fingerprint !== fingerprint) {
    attempt.current = { fingerprint, idempotencyKey: crypto.randomUUID() }
  }
  return attempt.current.idempotencyKey
}

export function WorkRequestCheck({ token, conversation, selection, onRequested }: {
  token: string
  conversation: string
  selection: Selection | null
  onRequested(): void
}) {
  const heading = useId(), field = useId()
  const [command, setCommand] = useState(defaultCommand)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const sending = useRef(false)
  const attempt = useRef<{ fingerprint: string; idempotencyKey: string } | null>(null)

  async function submit(body: BrowserWorkspaceCheckRequest, argv: string[]) {
    sending.current = true
    setPending(true)
    setError("")
    setNotice("")
    try {
      const response = await api<ResponseBody>(
        token, `${conversationPath(conversation)}${WORKSPACE_CHECK_REQUEST_PATH}`, { body },
      )
      const status = assertExactResponse(response, selectionFor(body), argv)
      attempt.current = null
      setNotice(progressMessage(status))
      onRequested()
    } catch (cause) {
      setError(responseError(cause))
    } finally {
      sending.current = false
      setPending(false)
    }
  }

  function selectionFor(body: BrowserWorkspaceCheckRequest): Selection {
    return { bindingID: body.bindingID, commit: body.commit, tree: body.tree }
  }

  async function requestCheck() {
    if (!selection || sending.current) return
    let argv: string[]
    try { argv = parseCommand(command) } catch (cause) { setError(errorMessage(cause)); setNotice(""); return }
    const fingerprint = JSON.stringify([selection.bindingID, selection.commit, selection.tree, argv])
    const body: BrowserWorkspaceCheckRequest = {
      idempotencyKey: requestKey(attempt, fingerprint),
      bindingID: selection.bindingID, commit: selection.commit, tree: selection.tree, argv,
    }
    await submit(body, argv)
  }

  return <section className="review-check-group" aria-labelledby={heading}>
    <h3 id={heading}>Request check</h3>
    {!selection
      ? <p className="connection-note">The workspace is cold or its current commit and tree could not be verified. Restore the workspace or refresh Review, then request a check for the exact revision.</p>
      : <>
        <p className="connection-note">Request a committed-only check for the exact observed commit and tree. The server pins the trusted collector image and timeout; working-tree edits remain unverified.</p>
        <Field>
          <FieldLabel htmlFor={field}>Check command (JSON argv)</FieldLabel>
          <Input id={field} value={command} onChange={event => setCommand(event.currentTarget.value)} />
        </Field>
        <div className="work-actions">
          <Button size="sm" variant="outline" pending={pending} pendingLabel="Requesting check…" onPress={() => void requestCheck()}>
            Request check
          </Button>
        </div>
        <FieldError className="field-error">{error}</FieldError>
        {notice && <p role="status" className="connection-note">{notice}</p>}
      </>}
  </section>
}
