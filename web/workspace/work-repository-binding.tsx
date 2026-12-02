import { useEffect, useId, useRef, useState, type FormEvent } from "react"
import { Button, Field, FieldLabel, Input } from "@aboiteau/ui"
import { parseWorkspaceRepositorySelection, type WorkspaceRepositoryBinding } from "../../src/workspace-repository"
import { bindWorkspaceRepository, errorMessage, readWorkspaceRepository } from "./work-data"

interface BindingSource {
  token: string
  conversation: string
  onSaving(saving: boolean): void
}

function RepositorySelectionForm({ pending, bind }: { pending: boolean; bind(form: FormData): void }) {
  const heading = useId()
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    bind(new FormData(event.currentTarget))
  }

  return (
    <form className="work-composer" onSubmit={submit}>
      <p className="connection-note">Save a GitHub repository and its branches before sending the first request.</p>
      <Field>
        <FieldLabel htmlFor={`${heading}-url`}>GitHub repository URL</FieldLabel>
        <Input id={`${heading}-url`} name="repository" type="url" maxLength={256} required readOnly={pending}
          placeholder="https://github.com/owner/repo" spellCheck={false} autoCapitalize="none" />
      </Field>
      <Field>
        <FieldLabel htmlFor={`${heading}-base`}>Base branch</FieldLabel>
        <Input id={`${heading}-base`} name="baseBranch" defaultValue="main" maxLength={200} required readOnly={pending}
          spellCheck={false} autoCapitalize="none" />
      </Field>
      <Field>
        <FieldLabel htmlFor={`${heading}-working`}>Working branch</FieldLabel>
        <Input id={`${heading}-working`} name="workingBranch" maxLength={200} required readOnly={pending}
          placeholder="aboiteau/task" spellCheck={false} autoCapitalize="none" />
      </Field>
      <div className="work-actions">
        <Button type="submit" variant="outline" pending={pending} pendingLabel="Saving repository…">Save repository binding</Button>
      </div>
    </form>
  )
}

function RepositoryBinding({ token, conversation, onSaving }: BindingSource) {
  const [binding, setBinding] = useState<WorkspaceRepositoryBinding | null>()
  const [error, setError] = useState("")
  const [checking, setChecking] = useState(0)
  const [pending, setPending] = useState(false)
  const saving = useRef(false)
  const focusSaved = useRef(false)

  /**
   * @effect Read the optional repository selection when its disclosure opens.
   * @effect-deps token, conversation, checking
   * @effect-side-effects Cancel the read when the selection form closes.
   * @effect-why-not-loader Opening the optional form initiates the read for this conversation.
   */
  useEffect(() => {
    const controller = new AbortController()
    void readWorkspaceRepository(token, conversation, controller.signal).then(
      (value) => { if (!controller.signal.aborted) setBinding(value) },
      (cause: unknown) => { if (!controller.signal.aborted) setError(errorMessage(cause)) },
    )
    return () => controller.abort()
  }, [token, conversation, checking])

  async function bind(form: FormData) {
    if (saving.current) return
    const selection = {
      repository: String(form.get("repository")).trim(), baseBranch: String(form.get("baseBranch")).trim(),
      workingBranch: String(form.get("workingBranch")).trim(),
    }
    saving.current = true
    onSaving(true)
    setPending(true)
    setError("")
    try {
      const saved = await bindWorkspaceRepository(token, conversation, parseWorkspaceRepositorySelection(selection))
      focusSaved.current = true
      setBinding(saved)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      saving.current = false
      onSaving(false)
      setPending(false)
    }
  }

  return (
    <div className="review-body">
      {binding === null && <RepositorySelectionForm pending={pending} bind={(form) => void bind(form)} />}
      {binding && <div className="work-summary-status" role="status" tabIndex={-1} ref={(node) => {
        if (!node || !focusSaved.current) return
        focusSaved.current = false
        node.focus()
      }}>
        <p>Repository binding saved.</p>
        <dl className="review-facts">
          <div><dt>Repository</dt><dd>{binding.repository}</dd></div>
          <div><dt>Branches</dt><dd>{binding.baseBranch} → {binding.workingBranch}</dd></div>
        </dl>
        {binding.status === "pending" && <p className="connection-note">The first request will use this repository.</p>}
      </div>}
      {binding === undefined && !error && <p role="status">Reading repository binding…</p>}
      {error && <p role="alert" className="field-error">{error}</p>}
      {binding === undefined && error && <Button size="sm" variant="outline" onPress={() => {
        setError("")
        setChecking(value => value + 1)
      }}>Check repository binding</Button>}
    </div>
  )
}

export function WorkRepositoryBinding(source: BindingSource) {
  const [open, setOpen] = useState(false)
  return (
    <details className="workspace-review" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Repository binding (optional)</summary>
      {open && <RepositoryBinding {...source} />}
    </details>
  )
}
