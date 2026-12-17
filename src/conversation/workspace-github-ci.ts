import type { KeyValueStorage } from "../state"
import { z } from "zod"
import { readGitHubCredential } from "../credential-read"
import { readGitHubWorkflowRuns } from "../github-workflow-runs"
import type { ConversationStore } from "../state"
import type { SettingsHandle } from "../vault"
import { WORKSPACE_GITHUB_CI_AUTHORITY_HEADER, WORKSPACE_GITHUB_CI_REVISION_LIMIT, workspaceGitHubCIObservationSchema, workspaceGitHubCIRunURL,
  type WorkspaceGitHubCIObservation, type WorkspaceGitHubCIReview, type WorkspaceGitHubCIRun } from "../workspace-github-ci"
import { parseWorkspaceRepositoryReceipt, type WorkspaceRepositoryReceipt } from "../workspace-repository"
import type { WorkspaceReviewHead } from "../workspace-review"
import { matchesReviewHead, selectedReviewBinding, workspaceReviewSelection } from "./workspace-review-selection"

const storageKey = "workspaceGitHubCI"
const historySchema = z.strictObject({ schemaVersion: z.literal(1), binding: z.unknown(), repositoryID: z.number().int().positive().safe(),
  observations: z.array(workspaceGitHubCIObservationSchema).max(WORKSPACE_GITHUB_CI_REVISION_LIMIT) })
type CIHistory = Omit<z.infer<typeof historySchema>, "binding"> & { binding: WorkspaceRepositoryReceipt }
type ReviewSelection = ReturnType<typeof workspaceReviewSelection>
type RefreshScope = { binding: WorkspaceRepositoryReceipt; revision: ReviewSelection["revision"]; settings: SettingsHandle }

function json(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { "cache-control": "no-store" } })
}

function changed(): Response { return json({ error: "Review changed. Refresh Review before checking GitHub Actions." }, 409) }
function unavailable(): Response { return json({ error: "GitHub Actions evidence is temporarily unavailable." }, 503) }

function sameBinding(left: unknown, right: WorkspaceRepositoryReceipt): boolean { return JSON.stringify(left) === JSON.stringify(right) }

function exactObservation(observation: WorkspaceGitHubCIObservation, head: Pick<WorkspaceReviewHead, "commit" | "tree">): boolean {
  return observation.commit === head.commit && observation.tree === head.tree
}

function reviewCI(head: Pick<WorkspaceReviewHead, "commit" | "tree"> | null, observations: WorkspaceGitHubCIObservation[]): WorkspaceGitHubCIReview {
  const matching = head && observations.find(observation => exactObservation(observation, head))
  return { current: !head ? "unknown" : matching?.runs.length ? "observed" : "unverified", observations }
}

function latestRun(prior: WorkspaceGitHubCIRun | undefined, next: WorkspaceGitHubCIRun): WorkspaceGitHubCIRun {
  if (!prior || prior.attempt < next.attempt) return next
  if (prior.attempt > next.attempt || prior.updatedAt > next.updatedAt) return prior
  return prior.status === "completed" && next.status !== "completed" ? prior : next
}

function updatedHistory(observations: WorkspaceGitHubCIObservation[], next: WorkspaceGitHubCIObservation): WorkspaceGitHubCIObservation[] {
  const prior = observations.find(observation => exactObservation(observation, next))
  const previousRuns = new Map(prior?.runs.map(run => [run.runID, run]))
  const runs = next.runs.map(run => latestRun(previousRuns.get(run.runID), run))
  return [{ ...next, runs }, ...observations.filter(observation => !exactObservation(observation, next))].slice(0, WORKSPACE_GITHUB_CI_REVISION_LIMIT)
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
    const parsed = historySchema.parse(value)
    const recordedBinding = parseWorkspaceRepositoryReceipt(parsed.binding)
    if (!sameBinding(recordedBinding, binding)) return undefined
    if (parsed.observations.some(observation => observation.runs.some(run => run.url !== workspaceGitHubCIRunURL(binding.repository, run)))) {
      throw new Error("Invalid retained GitHub Actions run link")
    }
    return { ...parsed, binding: recordedBinding }
  }

  async read(binding: WorkspaceRepositoryReceipt, head: WorkspaceReviewHead | null): Promise<WorkspaceGitHubCIReview | undefined> {
    if (!this.settings()) return undefined
    try { return reviewCI(head, (await this.history(binding))?.observations ?? []) }
    catch { return { ...reviewCI(head, []), unavailable: true } }
  }

  async refresh(request: Request): Promise<Response> {
    if (request.method !== "POST") return new Response("method not allowed", { status: 405, headers: { "cache-control": "no-store", allow: "POST" } })
    if (request.headers.get(WORKSPACE_GITHUB_CI_AUTHORITY_HEADER) !== "1") return json({ error: "Work authorization required." }, 403)
    let selection: ReviewSelection
    try { selection = workspaceReviewSelection(new URL(request.url).searchParams) }
    catch { return json({ error: "Select the reviewed binding, base, commit and tree." }, 400) }
    if (request.body || selection.revision.commit.length !== 40) return json({ error: "A full GitHub commit is required." }, 400)
    if (this.refreshing) return json({ error: "GitHub Actions evidence is already being refreshed." }, 429)
    this.refreshing = true
    try { return await this.observe(selection) }
    catch { return unavailable() }
    finally { this.refreshing = false }
  }

  private async observe(selection: ReviewSelection): Promise<Response> {
    const settings = this.settings()
    if (!settings) return json({ error: "Work authorization required." }, 403)
    const binding = selectedReviewBinding((await this.ports.store.get()).workspaceRepository, selection)
    if (!binding || !matchesReviewHead(await this.ports.head(binding), selection.revision)) return changed()
    return this.query({ binding, revision: selection.revision, settings })
  }

  private async query({ binding, revision, settings }: RefreshScope): Promise<Response> {
    const { repositoryID, runs, truncated } = await readGitHubWorkflowRuns({ repository: binding.repository, commit: revision.commit,
      token: await readGitHubCredential(settings, binding.repository) })
    const observation = { commit: revision.commit, tree: revision.tree, runs, truncated, observedAt: Date.now() }
    return this.ports.admission(async () => {
      if (!sameBinding((await this.ports.store.get()).workspaceRepository, binding)) return changed()
      if (!matchesReviewHead(await this.ports.head(binding), revision)) return changed()
      const prior = await this.history(binding)
      if (prior && prior.repositoryID !== repositoryID) return unavailable()
      const observations = updatedHistory(prior?.observations ?? [], observation)
      await this.ports.storage.put(storageKey, { schemaVersion: 1, binding, repositoryID, observations } satisfies CIHistory)
      return json({ githubCI: reviewCI(revision, observations) })
    })
  }

  async clear(): Promise<void> { await this.ports.storage.delete(storageKey) }
}
