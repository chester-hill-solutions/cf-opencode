import { workspaceSyncBackend as backend } from "../blood/api-workspace-sync"
import type { ConversationState } from "../state"
import { readWorkspaceRemoteHead } from "../workspace-publication"
import { WorkspaceRepositoryValidationError, type WorkspaceRepositoryReceipt } from "../workspace-repository"
import type { WorkspaceReviewHead } from "../workspace-review"
import type { WorkspaceSyncOutcome, WorkspaceSyncStatus } from "../workspace-sync"

const CONSTANTS = backend.workspaceSyncConstants()
type Stored = WorkspaceSyncStatus & { bindingID: string }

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

  private async binding(): Promise<WorkspaceRepositoryReceipt | null> {
    const value = (await this.options.state()).workspaceRepository
    const decision = backend.workspaceSyncBinding<WorkspaceRepositoryReceipt>({
      workspaceRepository: value ?? null,
    })
    if (decision.kind === "none") return null
    if (decision.kind === "invalid" || decision.binding === null) {
      throw new WorkspaceRepositoryValidationError()
    }
    return decision.binding
  }

  private async status(bindingID: string): Promise<WorkspaceSyncStatus> {
    const stored = await this.options.storage.get<Stored>(CONSTANTS.storageKey)
    return backend.workspaceSyncStatus<WorkspaceSyncStatus>({ stored: stored ?? null, bindingID })
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method === "GET") {
      const binding = await this.binding()
      const plan = backend.workspaceSyncGetPlan<WorkspaceSyncStatus>({ bindingPresent: binding !== null })
      if (!plan.read || binding === null) return reply(plan.status)
      return reply(await this.status(binding.bindingID))
    }
    if (request.method === "POST") return this.options.withLock(() => this.manual())
    if (request.method === "PUT") {
      const input: unknown = await request.json().catch(() => null)
      return this.options.withLock(() => this.setMode(input))
    }
    const route = backend.workspaceSyncRoute({ method: request.method })
    return new Response(route.message, { status: route.status, headers: { allow: route.allow } })
  }

  async arm() {
    const binding = await this.binding()
    const read = backend.workspaceSyncArmRead({ bindingPresent: binding !== null })
    if (!read || binding === null) return
    const status = await this.status(binding.bindingID)
    const plan = backend.workspaceSyncArmPlan({ status })
    if (plan.schedule) await this.options.schedule(Date.now() + plan.delayMs)
  }

  clear() {
    return this.options.storage.delete(CONSTANTS.storageKey)
  }

  async automatic() {
    return this.options.withLock(async () => {
      const binding = await this.binding()
      const eligible = backend.workspaceSyncAutomaticGate({
        bindingPresent: binding !== null,
        warm: binding !== null ? this.options.warm() : false,
      })
      if (!eligible || binding === null) return undefined
      const status = await this.status(binding.bindingID)
      if (!backend.workspaceSyncAutomaticMode({ status })) return undefined
      const record = backend.workspaceSyncAutomaticRecord({ busy: await this.options.busy() })
      if (record) await this.record(binding, status)
      const result = backend.workspaceSyncAutomaticResult({})
      return { rescheduleAt: Date.now() + result.delayMs }
    })
  }

  private async setMode(input: unknown) {
    const parsed = backend.workspaceSyncParseMode({ value: input ?? null })
    if (!parsed.ok) return reply({ error: parsed.error }, parsed.status)
    const binding = await this.binding()
    const bindingGate = backend.workspaceSyncModeBinding({ bindingPresent: binding !== null })
    if (!bindingGate.ok || binding === null) return reply({ error: bindingGate.error }, bindingGate.status)
    const current = await this.status(binding.bindingID)
    const status = backend.workspaceSyncStatusMode<WorkspaceSyncStatus>({ status: current, mode: parsed.mode })
    const needsWarm = backend.workspaceSyncModeWarm({ mode: status.mode })
    const effects = backend.workspaceSyncModeEffects({
      mode: status.mode,
      warm: needsWarm ? this.options.warm() : false,
    })
    if (effects.schedule) await this.options.schedule(Date.now() + effects.delayMs)
    if (effects.cancel) await this.options.cancel()
    await this.store(binding, status)
    return reply(status)
  }

  private async manual() {
    const binding = await this.binding()
    const eligibility = backend.workspaceSyncManualEligibility({
      bindingPresent: binding !== null,
      warm: binding !== null ? this.options.warm() : false,
    })
    if (!eligibility.ok || binding === null) return reply({ error: eligibility.error }, eligibility.status)
    const busy = backend.workspaceSyncManualBusy({ busy: await this.options.busy() })
    if (!busy.ok) return reply({ error: busy.error }, busy.status)
    return reply(await this.record(binding, await this.status(binding.bindingID)))
  }

  private store(binding: WorkspaceRepositoryReceipt, status: WorkspaceSyncStatus) {
    const stored = backend.workspaceSyncStored<Stored>({ status, bindingID: binding.bindingID })
    return this.options.storage.put<Stored>(CONSTANTS.storageKey, stored)
  }

  private async record(binding: WorkspaceRepositoryReceipt, status: WorkspaceSyncStatus): Promise<WorkspaceSyncStatus> {
    let outcome: WorkspaceSyncOutcome | null = null
    try { outcome = await this.sync(binding) } catch { outcome = null }
    const at = Date.now()
    const next = backend.workspaceSyncRecordUpdate<WorkspaceSyncStatus>({ status, outcome, at })
    await this.store(binding, next)
    return next
  }

  private async sync(binding: WorkspaceRepositoryReceipt): Promise<WorkspaceSyncOutcome> {
    const head = await this.options.head(binding)
    const headDecision = backend.workspaceSyncAfterHead({ bindingPresent: Boolean(head) })
    if (headDecision.done) return headDecision.outcome as WorkspaceSyncOutcome
    const token = await this.options.token(binding.repository)
    const target = await readWorkspaceRemoteHead({ repository: binding.repository, branch: binding.workingBranch, token })
    const targetDecision = backend.workspaceSyncAfterTarget({
      target: target ?? null,
      headCommit: (head as WorkspaceReviewHead).commit,
    })
    if (targetDecision.done) return targetDecision.outcome as WorkspaceSyncOutcome
    const plan = backend.workspaceSyncControlPlan({
      binding, expected: (head as WorkspaceReviewHead).commit, target: target as string, token: token ?? null,
    })
    const response = await this.options.control({
      method: plan.method,
      headers: { "content-type": plan.contentType },
      body: plan.body,
      redirect: plan.redirect,
      signal: AbortSignal.timeout(plan.timeoutMs),
    })
    const responseDecision = backend.workspaceSyncAfterControl({ ok: response.ok })
    if (responseDecision.cancelBody) await response.body?.cancel().catch(() => {})
    if (responseDecision.done) return responseDecision.outcome as WorkspaceSyncOutcome
    const result: unknown = await response.json()
    return backend.workspaceSyncResponseOutcome<WorkspaceSyncOutcome>({ value: result ?? null }).outcome
  }
}
