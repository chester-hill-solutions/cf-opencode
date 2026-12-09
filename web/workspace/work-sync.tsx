import { useCallback, useId, useRef, useState } from "react"
import { Button } from "@aboiteau/ui"
import type { WorkspaceSyncMode, WorkspaceSyncOutcome, WorkspaceSyncStatus } from "../../src/workspace-sync"
import { errorMessage, readSyncStatus, syncBranch, updateSyncMode } from "./work-data"
import { useWorkPoll } from "./work-poll"

const modes = [{ value: "manual", label: "Manual Sync" }, { value: "keep-synced", label: "Keep synced" }] as const
const results: Record<WorkspaceSyncOutcome, string> = {
  synced: "Branch synced. Review the new commit before requesting a revision.",
  current: "Branch is up to date.",
  "no-branch": "The working branch has no GitHub head yet.",
  "local-ahead": "The checkout has local commits ahead of GitHub.",
  diverged: "Local and GitHub commits have diverged. Reconcile the branch manually.",
  dirty: "The checkout has local changes or a Git operation in progress. Resolve those changes before syncing.",
  changed: "The checkout or GitHub branch moved during sync. Try again.",
  unavailable: "Branch sync is unavailable. Check the GitHub connection and workspace, then try again.",
}

interface WorkSyncProps {
  token: string
  conversation: string
  warm: boolean
  onSync(): void
}

export function WorkSync({ token, conversation, warm, onSync }: WorkSyncProps) {
  const id = useId()
  const [status, setStatus] = useState<WorkspaceSyncStatus | null>(null)
  const [selection, setSelection] = useState<WorkspaceSyncMode | null>(null)
  const [pending, setPending] = useState<"save" | "sync" | null>(null)
  const [error, setError] = useState("")
  const active = useRef(false)
  const seenSync = useRef(0)
  const applyStatus = useCallback((next: WorkspaceSyncStatus) => {
    setStatus(next)
    if (next.syncedAt && next.syncedAt > seenSync.current) {
      seenSync.current = next.syncedAt
      onSync()
    }
  }, [onSync])

  const poll = useCallback(async (signal: AbortSignal) => {
    try {
      const next = await readSyncStatus(token, conversation, signal)
      if (!signal.aborted && !active.current) applyStatus(next)
    } catch (cause) {
      if (!signal.aborted) setError(errorMessage(cause))
    }
  }, [token, conversation, applyStatus])
  useWorkPoll(pending === null, poll)

  async function apply(action: "save" | "sync", operation: () => Promise<WorkspaceSyncStatus>) {
    if (active.current) return
    active.current = true
    setPending(action)
    setError("")
    try {
      applyStatus(await operation())
      if (action === "save") setSelection(null)
    } catch (cause) { setError(errorMessage(cause)) }
    finally { active.current = false; setPending(null) }
  }

  if (!status) return error ? <p role="alert" className="field-error">{error}</p> : null
  const current = selection ?? status.mode
  return (
    <div className="review-sync">
      <form onSubmit={event => {
        event.preventDefault()
        if (current !== status.mode) void apply("save", () => updateSyncMode(token, conversation, current))
      }}>
        <fieldset className="settings-fieldset" disabled={pending !== null} aria-describedby={`${id}-hint`}>
          <legend>Branch sync</legend>
          <div className="work-actions">
            {modes.map(({ value: mode, label }) => (
              <div key={mode} className="review-sync-option">
                <input id={`${id}-${mode}`} type="radio" name={`${id}-mode`} checked={current === mode}
                  onChange={() => setSelection(mode)} />
                <label htmlFor={`${id}-${mode}`}>{label}</label>
              </div>
            ))}
            <Button size="sm" variant="outline" type="submit" isDisabled={current === status.mode} pending={pending === "save"}
              pendingLabel="Saving…">Save sync mode</Button>
          </div>
        </fieldset>
      </form>
      <p id={`${id}-hint`} className="connection-note">Keep synced checks GitHub about once a minute while this workspace is running and idle.</p>
      <Button size="sm" variant="outline" isDisabled={!warm || pending === "save"} pending={pending === "sync"}
        pendingLabel="Syncing…" onPress={() => { void apply("sync", () => syncBranch(token, conversation)) }}>Sync branch</Button>
      {!warm && <p className="connection-note">Branch sync resumes when this workspace is running.</p>}
      {status.result && <p role="status" className="connection-note">{results[status.result.outcome]}</p>}
      {error && <p role="alert" className="field-error">{error}</p>}
    </div>
  )
}
