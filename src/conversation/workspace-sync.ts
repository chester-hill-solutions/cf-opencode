import type { ConversationState } from "../state"
import { parseWorkspaceRepositoryReceipt, type WorkspaceRepositoryReceipt } from "../workspace-repository"
import { readWorkspaceRemoteHead } from "../workspace-publication"
import { workspaceSyncMode, workspaceSyncOutcome, type WorkspaceSyncOutcome, type WorkspaceSyncStatus } from "../workspace-sync"
import type { WorkspaceReviewHead } from "../workspace-review"

const storageKey = "workspaceBranchSync"
const interval = 60_000
type Stored = WorkspaceSyncStatus & { bindingID: string }
const manualDefault: WorkspaceSyncStatus = { mode: "manual", result: null, syncedAt: null }

interface SyncOptions {
  storage: {
    get<T>(key: string): Promise<T | undefined>
    put<T>(key: string, value: T): Promise<void>
    delete(key: string): Promise<boolean>
  }
  state: () => Promise<Pick<ConversationState, "workspaceRepository">>
  withLock: <T>(task: () => Promise<T>) => Promise<T>
  busy: () => Promise<boolean>
  warm: () => boolean
  head: (binding: WorkspaceRepositoryReceipt) => Promise<WorkspaceReviewHead | null>
  control: (init: RequestInit) => Promise<Response>
  token: (repository: string) => Promise<string | undefined>
  schedule: (at: number) => Promise<void>
  cancel: () => Promise<void>
}

function reply(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { "cache-control": "no-store" } })
}

export class ConversationWorkspaceSync {
  constructor(private readonly options: SyncOptions) {}

  private async binding() {
    const value = (await this.options.state()).workspaceRepository
    return value?.status === "bound" ? parseWorkspaceRepositoryReceipt(value) : null
  }

  private async status(bindingID: string): Promise<WorkspaceSyncStatus> {
    const stored = await this.options.storage.get<Stored>(storageKey)
    return stored?.bindingID === bindingID && workspaceSyncMode(stored.mode)
      ? { mode: stored.mode, result: stored.result, syncedAt: stored.syncedAt } : manualDefault
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method === "GET") {
      const binding = await this.binding()
      return reply(binding ? await this.status(binding.bindingID) : manualDefault)
    }
    if (request.method === "POST") return this.options.withLock(() => this.manual())
    if (request.method === "PUT") {
      const input: unknown = await request.json().catch(() => null)
      return this.options.withLock(() => this.setMode(input))
    }
    return new Response("method not allowed", { status: 405, headers: { allow: "GET, PUT, POST" } })
  }

  async arm() {
    const binding = await this.binding()
    if (binding && (await this.status(binding.bindingID)).mode === "keep-synced") {
      await this.options.schedule(Date.now() + interval)
    }
  }

  clear() {
    return this.options.storage.delete(storageKey)
  }

  async automatic() {
    return this.options.withLock(async () => {
      const binding = await this.binding()
      if (!binding || !this.options.warm()) return undefined
      const status = await this.status(binding.bindingID)
      if (status.mode !== "keep-synced") return undefined
      if (!await this.options.busy()) await this.record(binding, status)
      return { rescheduleAt: Date.now() + interval }
    })
  }

  private async setMode(input: unknown) {
    const mode = input && typeof input === "object" && "mode" in input ? input.mode : null
    if (!workspaceSyncMode(mode)) return reply({ error: "Choose Manual Sync or Keep synced." }, 400)
    const binding = await this.binding()
    if (!binding) return reply({ error: "Bind a repository before setting its branch sync mode." }, 409)
    const status = { ...await this.status(binding.bindingID), mode }
    if (mode === "keep-synced" && this.options.warm()) await this.options.schedule(Date.now() + 1_000)
    if (mode === "manual") await this.options.cancel()
    await this.store(binding, status)
    return reply(status)
  }

  private async manual() {
    const binding = await this.binding()
    if (!binding || !this.options.warm()) return reply({ error: "Open a running workspace with a bound repository before syncing." }, 409)
    if (await this.options.busy()) return reply({ error: "Wait for the current work and queued turns to finish before syncing." }, 409)
    return reply(await this.record(binding, await this.status(binding.bindingID)))
  }

  private store(binding: WorkspaceRepositoryReceipt, status: WorkspaceSyncStatus) {
    return this.options.storage.put<Stored>(storageKey, { ...status, bindingID: binding.bindingID })
  }

  private async record(binding: WorkspaceRepositoryReceipt, status: WorkspaceSyncStatus): Promise<WorkspaceSyncStatus> {
    const outcome = await this.sync(binding).catch(() => "unavailable" as const)
    const at = Date.now()
    const next = { ...status, result: { outcome, at }, syncedAt: outcome === "synced" ? at : status.syncedAt }
    await this.store(binding, next)
    return next
  }

  private async sync(binding: WorkspaceRepositoryReceipt): Promise<WorkspaceSyncOutcome> {
    const head = await this.options.head(binding)
    if (!head) return "unavailable"
    const token = await this.options.token(binding.repository)
    const target = await readWorkspaceRemoteHead({ repository: binding.repository, branch: binding.workingBranch, token })
    if (target === null) return "no-branch"
    if (head.commit === target) return "current"
    const response = await this.options.control({ method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceRepository: binding, expected: head.commit, target, token }),
      redirect: "manual", signal: AbortSignal.timeout(150_000),
    })
    if (!response.ok) { await response.body?.cancel().catch(() => {}); return "unavailable" }
    const result: unknown = await response.json()
    return workspaceSyncOutcome(result) ? result : "unavailable"
  }
}
