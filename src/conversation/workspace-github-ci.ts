import type { KeyValueStorage } from "../state"
import { workspaceGitHubCIBackend } from "../blood/api-workspace-github-ci"
import { workspaceReviewBackend } from "../blood/api-workspace-review"
import { readGitHubCredential } from "../credential-read"
import { readGitHubWorkflowRuns } from "../github-workflow-runs"
import type { ConversationStore } from "../state"
import type { SettingsHandle } from "../vault"
import { WORKSPACE_GITHUB_CI_AUTHORITY_HEADER,
  type WorkspaceGitHubCIObservation, type WorkspaceGitHubCIReview } from "../workspace-github-ci"
import { type WorkspaceRepositoryReceipt, WorkspaceRepositoryValidationError } from "../workspace-repository"
import type { WorkspaceReviewHead } from "../workspace-review"
import { matchesReviewHead, selectedReviewBinding, workspaceReviewSelection } from "./workspace-review-selection"

const storageKey = "workspaceGitHubCI"
type CIHistory = { schemaVersion: 1; binding: WorkspaceRepositoryReceipt; repositoryID: number; observations: WorkspaceGitHubCIObservation[] }
type ReviewSelection = ReturnType<typeof workspaceReviewSelection>
type RefreshScope = { binding: WorkspaceRepositoryReceipt; revision: ReviewSelection["revision"]; settings: SettingsHandle }

function json(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { "cache-control": "no-store" } })
}

function errorResponse(kind: "auth" | "selection" | "commit" | "busy" | "changed" | "unavailable"): Response {
  const plan = workspaceGitHubCIBackend.workspaceGitHubCIErrorPlan({ kind })
  return Response.json({ error: plan.error }, { status: plan.status, headers: { "cache-control": plan.cacheControl } })
}

function sameBinding(left: unknown, right: WorkspaceRepositoryReceipt): boolean {
  return workspaceReviewBackend.workspaceReviewRawMatches({
    state: { present: left !== undefined, value: left === undefined ? null : left },
    binding: right,
  })
}

function reviewCI(head: Pick<WorkspaceReviewHead, "commit" | "tree"> | null, observations: WorkspaceGitHubCIObservation[]): WorkspaceGitHubCIReview {
  const plan = workspaceGitHubCIBackend.workspaceGitHubCIReview({ head: head ? { commit: head.commit, tree: head.tree } : null, observations })
  return { current: plan.current, observations: plan.observations as WorkspaceGitHubCIObservation[] }
}

export class WorkspaceGitHubCI {
  private refreshing = false

  constructor(private readonly ports: {
    storage: KeyValueStorage
    store: Pick<ConversationStore, "get">
    settings(): SettingsHandle | undefined
    head(binding: WorkspaceRepositoryReceipt): Promise<WorkspaceReviewHead | null>
    admission<T>(operation: () => Promise<T>): Promise<T>
  }) {}

  private settings(): SettingsHandle | undefined {
    try { return this.ports.settings() } catch { return undefined }
  }

  private async history(binding: WorkspaceRepositoryReceipt): Promise<CIHistory | undefined> {
    const value = await this.ports.storage.get<unknown>(storageKey)
    if (value === undefined) return undefined
    const result = workspaceGitHubCIBackend.workspaceGitHubCIHistory({ value, binding })
    if (result.ok) return result.history as CIHistory
    if (result.reason === "binding_mismatch") return undefined
    if (result.reason === "invalid_binding") throw new WorkspaceRepositoryValidationError()
    throw new Error(result.error)
  }

  async read(binding: WorkspaceRepositoryReceipt, head: WorkspaceReviewHead | null): Promise<WorkspaceGitHubCIReview | undefined> {
    if (!this.settings()) return undefined
    try { return reviewCI(head, (await this.history(binding))?.observations ?? []) }
    catch { return { ...reviewCI(head, []), unavailable: true } }
  }

  async refresh(request: Request): Promise<Response> {
    let selection: ReviewSelection | null = null
    let selectionOk = false
    try { selection = workspaceReviewSelection(new URL(request.url).searchParams); selectionOk = true } catch { selection = null }
    const plan = workspaceGitHubCIBackend.workspaceGitHubCIRefreshPlan({
      method: request.method,
      header: request.headers.get(WORKSPACE_GITHUB_CI_AUTHORITY_HEADER),
      selectionOk,
      commit: selection?.revision.commit ?? "",
      hasBody: Boolean(request.body),
      refreshing: this.refreshing,
    })
    if (plan.action === "respond_text") return new Response(plan.message, {
      status: plan.status, headers: { "cache-control": plan.cacheControl, allow: plan.allow },
    })
    if (plan.action !== "observe") return Response.json({ error: plan.error }, {
      status: plan.status, headers: { "cache-control": plan.cacheControl },
    })
    if (!selection) return errorResponse("selection")
    this.refreshing = true
    try { return await this.observe(selection) }
    catch { return errorResponse("unavailable") }
    finally { this.refreshing = false }
  }

  private async observe(selection: ReviewSelection): Promise<Response> {
    const settings = this.settings()
    if (!settings) return errorResponse("auth")
    const binding = selectedReviewBinding((await this.ports.store.get()).workspaceRepository, selection)
    if (!binding || !matchesReviewHead(await this.ports.head(binding), selection.revision)) return errorResponse("changed")
    return this.query({ binding, revision: selection.revision, settings })
  }

  private async query({ binding, revision, settings }: RefreshScope): Promise<Response> {
    const { repositoryID, runs, truncated } = await readGitHubWorkflowRuns({ repository: binding.repository, commit: revision.commit,
      token: await readGitHubCredential(settings, binding.repository) })
    const observation: WorkspaceGitHubCIObservation = { commit: revision.commit, tree: revision.tree, runs, truncated, observedAt: Date.now() }
    return this.ports.admission(async () => {
      if (!sameBinding((await this.ports.store.get()).workspaceRepository, binding)) return errorResponse("changed")
      if (!matchesReviewHead(await this.ports.head(binding), revision)) return errorResponse("changed")
      const prior = await this.history(binding)
      const plan = workspaceGitHubCIBackend.workspaceGitHubCICommitPlan({
        prior: prior ?? null, repositoryID, observation, commit: revision.commit, tree: revision.tree,
      })
      if (plan.action !== "commit") return errorResponse("unavailable")
      const observations = plan.observations as WorkspaceGitHubCIObservation[]
      await this.ports.storage.put(storageKey, { schemaVersion: 1, binding, repositoryID, observations } satisfies CIHistory)
      const githubCI: WorkspaceGitHubCIReview = { current: plan.current as WorkspaceGitHubCIReview["current"], observations }
      return json({ githubCI })
    })
  }

  async clear(): Promise<void> { await this.ports.storage.delete(storageKey) }
}
