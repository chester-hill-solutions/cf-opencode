import { useId, useState, type FormEvent } from "react"
import { Button, Field, FieldLabel, Input, Textarea } from "@aboiteau/ui"
import type { GitHubReviewPreviewInput, GitHubReviewPreviewResult } from "../../src/github-review-preview-contract"
import { errorMessage, previewGitHubReview } from "./work-data"

const reasons: Record<GitHubReviewPreviewResult["reason"], string> = {
  matched: "The pull request matches this review rule.",
  "wrong-repository": "The pull request belongs to a different repository.",
  "wrong-reviewer": "The requested reviewer does not match.",
  "wrong-pull-request": "The pull request number does not match.",
  "wrong-base-branch": "The target branch does not match.",
  draft: "The pull request is a draft.",
  closed: "The pull request is closed.",
  "missing-labels": "The pull request is missing required labels.",
  superseded: "This review request has been superseded.",
}

export function WorkGitHubReviewPreview({ token, conversation }: { token: string; conversation: string }) {
  const [pending, setPending] = useState(false)
  const [result, setResult] = useState<GitHubReviewPreviewResult | null>(null)
  const [error, setError] = useState("")
  const id = useId()

  function clearResult() {
    setResult(null)
    setError("")
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    if (!form.reportValidity() || pending) return
    const values = new FormData(form)
    const body: GitHubReviewPreviewInput = {
      pullNumber: Number(values.get("pullNumber")),
      reviewer: { kind: values.get("reviewerKind") === "team" ? "team" : "user", id: Number(values.get("reviewerID")) },
      baseBranch: String(values.get("baseBranch")),
      requiredLabels: String(values.get("requiredLabels")).split(/\r?\n/).map((label) => label.trim()).filter(Boolean),
    }
    setPending(true)
    clearResult()
    try {
      setResult(await previewGitHubReview(token, conversation, body, AbortSignal.timeout(30_000)))
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setPending(false)
    }
  }

  return (
    <details className="workspace-review">
      <summary id={`${id}-title`}>PR review preview</summary>
      <form className="work-composer" aria-labelledby={`${id}-title`} onSubmit={(event) => void submit(event)} onChange={clearResult}>
        <Field>
          <FieldLabel htmlFor={`${id}-number`}>PR number (required)</FieldLabel>
          <Input id={`${id}-number`} name="pullNumber" type="text" inputMode="numeric" pattern="[1-9][0-9]*" maxLength={16} required disabled={pending} />
        </Field>
        <Field>
          <FieldLabel htmlFor={`${id}-kind`}>Reviewer type (required)</FieldLabel>
          <select id={`${id}-kind`} name="reviewerKind" required disabled={pending} defaultValue="user">
            <option value="user">User</option><option value="team">Team</option>
          </select>
        </Field>
        <Field>
          <FieldLabel htmlFor={`${id}-reviewer`}>GitHub reviewer ID (required)</FieldLabel>
          <Input id={`${id}-reviewer`} name="reviewerID" type="text" inputMode="numeric" pattern="[1-9][0-9]*" maxLength={16} required disabled={pending} />
        </Field>
        <Field>
          <FieldLabel htmlFor={`${id}-branch`}>Target branch (required)</FieldLabel>
          <Input id={`${id}-branch`} name="baseBranch" required maxLength={200} pattern="[^\s\p{Cc}]+" autoCapitalize="none" spellCheck={false} disabled={pending} />
        </Field>
        <Field>
          <FieldLabel htmlFor={`${id}-labels`}>Required labels (optional)</FieldLabel>
          <Textarea id={`${id}-labels`} name="requiredLabels" maxLength={1050} aria-describedby={`${id}-labels-hint`} disabled={pending} />
          <p id={`${id}-labels-hint`} className="connection-note">Enter one label per line.</p>
        </Field>
        <div className="work-actions"><Button type="submit" pending={pending} pendingLabel="Checking…">Preview review</Button></div>
      </form>
      {(pending || result) && <div className="work-summary-status" role="status">
        {pending && <p>Checking the pull request…</p>}
        {result && <>
          <p>{reasons[result.reason]}</p>
          {result.missingLabels?.length ? <p>Missing labels {result.missingLabels.join(", ")}</p> : null}
          <p>Head commit <code>{result.headSHA}</code></p>
        </>}
      </div>}
      {error && <p role="alert" className="field-error">{error}</p>}
    </details>
  )
}
