import { useEffect, useId, useRef, useState, type FormEvent, type RefObject } from "react"
import { Button, Field, FieldLabel, Input } from "@aboiteau/ui"
import { parseWorkspaceRepositorySelection, type WorkspaceRepositoryBinding } from "../../src/workspace-repository"
import { bindWorkspaceRepository, errorMessage, readWorkspaceRepository } from "./work-data"

interface BindingSource {
  token: string
  conversation: string
  onSaving(saving: boolean): void
  onBinding(binding: WorkspaceRepositoryBinding | null): void
  selectionAllowed: boolean
}

interface RepositoryBindingProps extends BindingSource { open: boolean }

function RepositorySelectionForm({ pending, bind }: { pending: boolean; bind(form: FormData): void }) {
  const heading = useId()
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    bind(new FormData(event.currentTarget))
  }

  return (
    <form className="work-composer" onSubmit={submit}>
      <p className="connection-note">General Work can continue without a repository. Save one only when this request needs a checkout; saving it does not start the workspace or install dependencies.</p>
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

function RepositorySelectionContent({ binding, selectionAllowed, open, pending, bind, focusSaved }: {
  binding?: WorkspaceRepositoryBinding | null
  selectionAllowed: boolean
  open: boolean
  pending: boolean
  bind(form: FormData): void
  focusSaved: RefObject<boolean>
}) {
  if (binding === undefined) return null
  if (binding === null) {
    if (!selectionAllowed) return <p>No repository is selected. Work can continue without one.</p>
    return open ? <RepositorySelectionForm pending={pending} bind={bind} /> : null
  }
  return <div className="work-summary-status" role="status" tabIndex={-1} ref={(node) => {
    if (!node || !focusSaved.current) return
    focusSaved.current = false
    node.focus()
  }}>
    <p>Selected repository</p>
    <dl className="review-facts">
      <div><dt>Repository</dt><dd>{binding.repository}</dd></div>
      <div><dt>Branches</dt><dd>{binding.baseBranch} → {binding.workingBranch}</dd></div>
    </dl>
    {binding.status === "pending" && <p className="connection-note">The first request will use this repository.</p>}
  </div>
}

function RepositoryBinding({ token, conversation, onSaving, onBinding, selectionAllowed, open }: RepositoryBindingProps) {
  const [binding, setBinding] = useState<WorkspaceRepositoryBinding | null>()
  const [error, setError] = useState("")
  const [checking, setChecking] = useState(0)
  const [pending, setPending] = useState(false)
  const saving = useRef(false)
  const focusSaved = useRef(false)

  /**
   * @effect Read the conversation's repository selection passively.
   * @effect-deps token, conversation, checking, onBinding
   * @effect-side-effects Cancel the read when the conversation changes or the component closes.
   * @effect-why-not-loader This is a passive summary; only the explicit disclosure exposes the setter.
   */
  useEffect(() => {
    const controller = new AbortController()
    void readWorkspaceRepository(token, conversation, controller.signal).then(
      (value) => { if (!controller.signal.aborted) { setBinding(value); onBinding(value) } },
      (cause: unknown) => { if (!controller.signal.aborted) setError(errorMessage(cause)) },
    )
    return () => controller.abort()
  }, [token, conversation, checking, onBinding])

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
      onBinding(saved)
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
      <RepositorySelectionContent binding={binding} selectionAllowed={selectionAllowed} open={open}
        pending={pending} bind={(form) => void bind(form)} focusSaved={focusSaved} />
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
  if (!source.selectionAllowed) return <section aria-labelledby="repository-binding-heading">
    <h3 id="repository-binding-heading">Repository binding</h3>
    <RepositoryBinding {...source} open={false} />
  </section>
  return (
    <details className="workspace-review" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Repository binding (optional)</summary>
      <RepositoryBinding {...source} open={open} />
    </details>
  )
}
