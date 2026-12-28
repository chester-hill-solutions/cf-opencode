import type { Observation } from "./turn-execution"
import { slackAccess } from "../slack-access"
import { createKeyValueVaultStore } from "@chester-hill-solutions/vault/core"
import { workspaceStatusToken } from "../agent-tool-token"
import { bearerAuthorized, sha256Hex } from "../control-auth"
import type { Env } from "../env"
import { logEvent } from "../log"
import { parseConversationKey } from "../tenancy"
import { observeTurnMessages, type MessageInfo } from "../messages"
import type { makeClient } from "../opencode"
import type { ConversationState, ConversationStore } from "../state"
import { accountVault, agentVaultWorkspace, workspaceID } from "../vault"
import { privateSlackReply } from "../workspace-access-slack"
import { workspaceCredentialOwner, workspaceCredentialStub, type SavedWorkspaceStatus } from "../workspace-credential-vault"
import { channelOwnsConversation } from "../workspace-access-ingress"
import type { SlackAccessRequester } from "./requests"
import { previousSlackWorkspace } from "./slack-workspace-context"
import { randomWorkspaceAccessCapability, readWorkspaceStatus, resolveWorkspaceStatus, WORKSPACE_STATUS_AGENT_PATH, workspaceStatusConnections,
  workspaceStatusProviders, type WorkspaceStatusConnection } from "../workspace-access"
import { workspaceAccessBackend as backend } from "../blood/api-workspace-access"

const ACCESS = backend.workspaceAccessConstants()
const REQUEST = ACCESS.requestKey
const CLOSED = () => new Response(null, { status: 410 })
const reply = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } })

interface AccessRequest {
  turnID: string
  sessionID: string
  requester: SlackAccessRequester
  connection: WorkspaceStatusConnection
  credential: string
  expiresAt: number
  resumeID: string
  prompt?: { pendingUntil: number; posted?: true }
  link?: { hash: string; expiresAt: number }
  outcome?: "verified" | "expired"
  verifiedAt?: number
  remembered?: true
  deliveredByTool?: true
}

type AccessScope = Pick<AccessRequest, "requester" | "turnID" | "sessionID">
type AccessTarget = Omit<AccessRequest, "expiresAt" | "resumeID">
type ReadStatus = Extract<SavedWorkspaceStatus, { kind: "ok" }>

interface Options {
  env: Env
  storage: DurableObjectStorage
  store: ConversationStore
  key(): string | undefined
  token(): Promise<string | undefined>
  slack(method: string, body: Record<string, unknown>): Promise<Record<string, unknown>>
  waitUntil(task: Promise<unknown>): void
  wake(state: ConversationState): Promise<void>
  withClient<T>(fn: (client: ReturnType<typeof makeClient>) => Promise<T>): Promise<T>
}

export class ConversationWorkspaceAccess {
  constructor(private readonly options: Options) {}
  private get storage() { return this.options.storage }
  /** Vault namespace: the conversation's agent, or the legacy single tenant. */
  private get namespace() {
    const agent = parseConversationKey(this.options.key())
    return `workspace-access/${agent ? agentVaultWorkspace(agent) : workspaceID(this.options.env)}`
  }

  route(request: Request): Promise<Response> | undefined {
    const path = new URL(request.url).pathname
    if (path === WORKSPACE_STATUS_AGENT_PATH) return this.tool(request)
    const route = backend.workspaceAccessRoute({ path })
    return route.kind === "intake" ? this.intake(request, path) : undefined
  }

  private async tool(request: Request): Promise<Response> {
    const method = backend.workspaceAccessToolMethod({ method: request.method })
    if (!method.ok) return reply({ error: method.error }, method.status)
    const token = await this.options.token()
    const authorized = token ? bearerAuthorized(request.headers.get("authorization"), workspaceStatusToken(token)) : false
    const auth = backend.workspaceAccessToolAuth({ tokenPresent: Boolean(token), authorized })
    if (!auth.ok) return reply({ error: auth.error }, auth.status)
    const parsed = backend.workspaceAccessToolInput({ value: await request.json().catch(() => null) })
    if (!parsed.ok) return reply({ error: parsed.error }, parsed.status)
    const state = await this.options.store.get()
    const scope = backend.workspaceAccessToolScope<SlackAccessRequester>({ state, sessionID: parsed.value.sessionID })
    if (!scope.ok) return reply({ error: scope.error }, scope.status)
    return this.lookup(parsed.value.workspace ?? undefined, scope.scope)
  }

  private async lookup(workspace: string | undefined, scope: AccessScope): Promise<Response> {
    const [connections, providers] = this.catalog()
    if (!workspace) {
      const plan = backend.workspaceAccessCatalogReply({ connections, providers })
      return reply(plan.body, plan.status)
    }
    const connection = resolveWorkspaceStatus(workspace, connections, providers)
    if (!connection) {
      const plan = backend.workspaceAccessErrorReply({ kind: "workspace-not-found" })
      return reply(plan.body, plan.status)
    }
    const credential = await workspaceCredential(scope.requester, connection)
    const target = { ...scope, credential, connection }
    const result = await this.readSaved(target)
    const plan = backend.workspaceAccessLookupResult({ result, connection })
    if (plan.action === "unavailable") return reply(plan.body, plan.status)
    if (plan.action === "request") return this.requestAccess(target)
    await this.stage({ ...target, outcome: "verified", deliveredByTool: true })
    return reply(plan.body, plan.status)
  }

  private async readSaved(target: AccessTarget): Promise<SavedWorkspaceStatus> {
    if (!await this.stillAssigned(target.requester)) return { kind: "unavailable" }
    const owner = workspaceCredentialOwner(this.options.env, this.options.key(), target.requester)
    try {
      const stub = await workspaceCredentialStub(this.options.env, owner)
      const workspace = target.connection.workspace
      const result = await stub.readSlackWorkspaceCredential(owner, workspace)
      if (result.kind !== "missing") return result
      const key = await this.legacyKey(target)
      if (!key) return result
      if (!await stub.rememberSlackWorkspaceCredential(owner, workspace, key, 0)) return { kind: "unavailable" }
      return await stub.readSlackWorkspaceCredential(owner, workspace)
    } catch {
      logEvent("workspace_access.saved_credential_unavailable")
      return { kind: "unavailable" }
    }
  }

  private async stage(scope: AccessTarget): Promise<AccessRequest | undefined> {
    const fresh = backend.workspaceAccessStageRecord<AccessRequest>({
      scope,
      now: Date.now(),
      uuid: crypto.randomUUID(),
    })
    return this.storage.transaction(async txn => {
      const prior = await txn.get<AccessRequest>(REQUEST)
      if (backend.workspaceAccessStagePriorMatches({ prior: prior ?? null, fresh })) return prior
      const state = await this.options.store.get()
      if (!backend.workspaceAccessActiveRequest({ state, row: fresh })) return undefined
      await txn.put(REQUEST, fresh)
      return fresh
    })
  }

  private async requestAccess(scope: AccessTarget): Promise<Response> {
    const row = await this.stage(scope)
    const plan = backend.workspaceAccessRequestAccessPlan({ row: row ?? null, credential: scope.credential })
    if (plan.action !== "wait" || !row) return reply(plan.response.body, plan.response.status)
    await this.postPrompt(row).catch(() => {})
    return reply(plan.response.body, plan.response.status)
  }

  private async postPrompt(row: AccessRequest) {
    const key = this.options.key()
    if (!key || !await this.stillAssigned(row.requester)) return
    const claimed = await this.storage.transaction(async txn => {
      const current = await txn.get<AccessRequest>(REQUEST)
      const claim = backend.workspaceAccessPromptClaim<AccessRequest>({
        current: current ?? null,
        resumeID: row.resumeID,
        now: Date.now(),
      })
      if (claim.action !== "claim" || !claim.record) return false
      await txn.put(REQUEST, claim.record)
      return true
    })
    if (!claimed) return
    const body = backend.workspaceAccessPromptMessage({ key, row })
    await this.options.slack("chat.postMessage", body)
    await this.storage.transaction(async txn => {
      const current = await txn.get<AccessRequest>(REQUEST)
      const posted = backend.workspaceAccessPromptPosted<AccessRequest>({
        current: current ?? null,
        resumeID: row.resumeID,
      })
      if (posted.action === "update" && posted.record) await txn.put(REQUEST, posted.record)
    })
  }

  private async intake(request: Request, path: string): Promise<Response> {
    const route = backend.workspaceAccessIntakeRoute({ method: request.method, path })
    if (route.action === "method-not-allowed") return new Response(null, { status: 405 })
    if (route.action === "migrate") return this.migrate()
    const body: unknown = await request.json().catch(() => null)
    if (route.action === "link") {
      const parsed = backend.workspaceAccessIssueInput({ value: body })
      return parsed.ok ? this.issueLink(parsed.value) : CLOSED()
    }
    const parsed = backend.workspaceAccessSubmitInput({ value: body })
    return route.action === "submit" && parsed.ok ? this.submit(parsed.value) : CLOSED()
  }

  private async issueLink(actor: { turnID: string; user: string; team: string; channel: string }): Promise<Response> {
    const capability = randomWorkspaceAccessCapability()
    const hash = await sha256Hex(capability)
    return this.storage.transaction(async txn => {
      const [row, state] = await Promise.all([txn.get<AccessRequest>(REQUEST), this.options.store.get()])
      const gate = backend.workspaceAccessIssueLinkGate({ row: row ?? null, state, actor, now: Date.now() })
      if (gate.action === "closed") return CLOSED()
      if (gate.action === "forbidden") return new Response(null, { status: 403 })
      const result = backend.workspaceAccessIssueLinkResult<AccessRequest>({
        row,
        hash,
        capability,
        now: Date.now(),
      })
      await txn.put(REQUEST, result.record)
      return reply(result.reply)
    })
  }

  private async submit(input: { turnID: string; capability: string; key: string; origin: string }): Promise<Response> {
    const [hash, row, state] = await Promise.all([
      sha256Hex(input.capability),
      this.storage.get<AccessRequest>(REQUEST),
      this.options.store.get(),
    ])
    const gate = backend.workspaceAccessSubmitGate({ row: row ?? null, state, input, hash, now: Date.now() })
    if (gate.action !== "proceed") return CLOSED()
    const current = row as AccessRequest
    if (!this.stillConfigured(current) || !await this.stillAssigned(current.requester)) return CLOSED()
    this.options.waitUntil(privateSlackReply(this.options.env.SLACK_BOT_TOKEN, current.requester,
      ACCESS.receiptText, current.requester.thread).catch(() => logEvent("workspace_access.submission_receipt_failed")))
    const result = await readWorkspaceStatus(current.connection, input.key)
    const outcome = backend.workspaceAccessSubmitResult({ result })
    if (!outcome.ok) return new Response(null, { status: outcome.status })
    const verifiedAt = Date.now()
    if (!await this.accept(current, input.key, hash, verifiedAt)) return CLOSED()
    await this.remember(current, input.key, verifiedAt)
    return new Response(null, { status: 204 })
  }

  private stillConfigured(row: AccessRequest): boolean {
    const current = resolveWorkspaceStatus(row.connection.workspace, ...this.catalog())
    return backend.workspaceAccessConnectionsEqual({
      currentPresent: current !== undefined,
      current: current ?? null,
      configured: row.connection,
    })
  }

  private catalog() {
    return [workspaceStatusConnections(this.options.env.WORKSPACE_STATUS_CONNECTIONS),
      workspaceStatusProviders(this.options.env.WORKSPACE_STATUS_PROVIDERS)] as const
  }

  private async accept(row: AccessRequest, key: string, hash: string, verifiedAt: number): Promise<boolean> {
    return this.storage.transaction(async txn => {
      const [current, state] = await Promise.all([txn.get<AccessRequest>(REQUEST), this.options.store.get()])
      const allowed = backend.workspaceAccessAcceptGate({ current: current ?? null, state, row, hash, now: Date.now() })
      if (!allowed || !current) return false
      const vault = accountVault(this.options.env, txn)
      if (!vault) throw new Error(ACCESS.vaultStorageError)
      await vault.setSecret(this.namespace, row.credential, key)
      const record = backend.workspaceAccessVerifiedRecord<AccessRequest>({ current, verifiedAt })
      await txn.put(REQUEST, record)
      await this.options.wake(state)
      return true
    })
  }

  private legacyKey(target: AccessTarget) {
    return accountVault(this.options.env, this.storage)?.getSecret(this.namespace, target.credential)
  }

  private async remember(row: AccessRequest, key: string, verifiedAt: number): Promise<boolean> {
    const owner = workspaceCredentialOwner(this.options.env, this.options.key(), row.requester)
    try {
      const stub = await workspaceCredentialStub(this.options.env, owner)
      const saved = await stub.rememberSlackWorkspaceCredential(owner, row.connection.workspace, key, verifiedAt)
      if (saved) await this.finishRemembering(row, verifiedAt)
      return saved
    } catch {
      logEvent("workspace_access.remember_unavailable")
      return false
    }
  }

  private async finishRemembering(row: AccessRequest, verifiedAt: number) {
    await this.storage.transaction(async txn => {
      const current = await txn.get<AccessRequest>(REQUEST)
      const decision = backend.workspaceAccessFinishRememberGate<AccessRequest>({
        current: current ?? null,
        row,
        verifiedAt,
      })
      if (decision.action !== "remember" || !decision.record) return
      const vault = accountVault(this.options.env, txn)
      if (!vault) return
      await vault.deleteSecret(this.namespace, decision.credential)
      await txn.put(REQUEST, decision.record)
    })
  }

  private async migrate(): Promise<Response> {
    const row = await this.storage.get<AccessRequest>(REQUEST)
    if (!backend.workspaceAccessMigrateVerified({ row: row ?? null })) return CLOSED()
    const current = row as AccessRequest
    if (!this.stillConfigured(current)) return CLOSED()
    if (!await this.stillAssigned(current.requester)) return CLOSED()
    if (backend.workspaceAccessMigrateRemembered({ row: current })) {
      const plan = backend.workspaceAccessRememberReply({ saved: true })
      return reply(plan.body, plan.status)
    }
    const key = await this.legacyKey(current)
    if (!key) return CLOSED()
    const saved = await this.remember(current, key, current.verifiedAt ?? 0)
    const plan = backend.workspaceAccessRememberReply({ saved })
    return reply(plan.body, plan.status)
  }

  private async stillAssigned({ team, channel, user }: SlackAccessRequester): Promise<boolean> {
    if (await slackAccess(this.options.env, { team, channel, user }, this.options.key(), "link") !== "allowed") return false
    return channelOwnsConversation(this.options.env, team, channel, this.options.key())
  }

  /** Preserve the original turn before the receipt and observe only work after it. */
  async observe<T extends Observation>(state: ConversationState, observed: T): Promise<T> {
    if (!backend.workspaceAccessObserveEntry({ state })) return observed
    return this.observeActive(state, observed)
  }

  private async observeActive<T extends Observation>(state: ConversationState, observed: T): Promise<T> {
    const access = await this.observeAccess(state, observed.messages)
    const plan = backend.workspaceAccessObservePlan({ state, row: access?.row ?? null, messages: observed.messages })
    if (plan.action === "resume") return this.resumedObservation(state, observed, access?.row as AccessRequest)
    if (plan.action === "continue" && await this.continueWhenReady(access?.row as AccessRequest, access?.status)) {
      return { ...observed, settled: false, failure: undefined, reply: "" }
    }
    return observed
  }

  private async observeAccess(state: ConversationState, messages: MessageInfo[]) {
    const prior = await this.storage.get<AccessRequest>(REQUEST)
    const start = backend.workspaceAccessObserveStart({ state, prior: prior ?? null })
    if (start.action === "prior") return { row: prior }
    return this.requestKnownWorkspace(state, messages)
  }

  private resumedObservation<T extends Observation>(state: ConversationState, observed: T, row: AccessRequest): T {
    const values = observeTurnMessages(observed.messages, {
      baseline: row.resumeID,
      replyBaseline: row.resumeID,
      runStartedAt: state.runStartedAt,
    })
    return { ...observed, settled: values.settled, reply: values.reply, failure: values.failure }
  }

  /** A configured link from the requester can open the form without model tool discovery. */
  private async requestKnownWorkspace(state: ConversationState, messages: MessageInfo[]): Promise<{ row?: AccessRequest; status?: ReadStatus } | undefined> {
    const scope = state.sessionID
      ? backend.workspaceAccessScope<SlackAccessRequester>({ state, sessionID: state.sessionID }).scope
      : null
    if (!scope) return undefined
    const source = backend.workspaceAccessWorkspaceSource({ requester: scope.requester })
    const workspace = source.action === "use" ? source.workspace
      : source.action === "retry"
        ? await previousSlackWorkspace(state, scope.requester, messages, this.options.env.WORKSPACE_STATUS_PROVIDERS)
        : undefined
    if (!workspace) return undefined
    const connection = resolveWorkspaceStatus(workspace, ...this.catalog())
    if (!connection || !this.options.env.VAULT_MASTER_KEY) return undefined
    const credential = await workspaceCredential(scope.requester, connection)
    const target = { ...scope, credential, connection }
    const result = await this.readSaved(target)
    const action = backend.workspaceAccessSavedStatusAction({ result })
    if (action.action === "unavailable") return undefined
    if (action.action === "ok") return { row: await this.stage({ ...target, outcome: "verified" }), status: result as ReadStatus }
    await this.requestAccess(target)
    return { row: await this.storage.get<AccessRequest>(REQUEST) }
  }

  private async continueWhenReady(row: AccessRequest, status?: ReadStatus) {
    const gate = backend.workspaceAccessContinueGate({ row, now: Date.now() })
    if (gate.action === "waiting") {
      if (gate.postPrompt) await this.postPrompt(row).catch(() => {})
      return true
    }
    if (!await this.stillAssigned(row.requester)) return false
    const outcome = row.outcome ?? await this.expire(row)
    if (outcome) await this.resume(row, outcome, status)
    return true
  }

  private async resume(row: AccessRequest, outcome: NonNullable<AccessRequest["outcome"]>, status?: ReadStatus) {
    const current = await this.options.store.get()
    if (!backend.workspaceAccessActiveRequest({ state: current, row })) return
    if (backend.workspaceAccessResumeNeedsPatch({ current, requester: row.requester })) {
      await this.options.store.patch(backend.workspaceAccessResumePatch({ requester: row.requester }))
    }
    const text = outcome === "verified" ? await this.resumeWithStatus(row, status) : ACCESS.expiredContinuation
    const payload = backend.workspaceAccessSyntheticPayload({ row, text })
    await this.options.withClient(async client => {
      // Credential reads and acquiring a runtime can both outlive the original
      // turn. Recheck ownership at the last await before sending the continuation.
      if (!await this.canResume(row, outcome)) return
      await client.session.synthetic(payload, { signal: AbortSignal.timeout(8_000) })
    })
  }

  private async canResume(row: AccessRequest, outcome: NonNullable<AccessRequest["outcome"]>): Promise<boolean> {
    if (!await this.stillAssigned(row.requester)) return false
    const [state, latest] = await Promise.all([this.options.store.get(), this.storage.get<AccessRequest>(REQUEST)])
    return backend.workspaceAccessCanResume({ state, latest: latest ?? null, row, outcome })
  }

  private async resumeWithStatus(row: AccessRequest, known?: ReadStatus): Promise<string> {
    const prompt = backend.workspaceAccessVerifiedPrompt({ row })
    if (!this.stillConfigured(row)) return backend.workspaceAccessUnavailableVerifiedText({ prompt })
    const remember = backend.workspaceAccessResumeRememberGate({ row })
    if (remember.needs) {
      const key = await this.legacyKey(row)
      if (key && !await this.remember(row, key, remember.verifiedAt)) throw new Error(ACCESS.vaultSaveError)
    }
    const status = known ?? await this.readSaved(row)
    return backend.workspaceAccessResumeStatusText({ prompt, status })
  }

  private async expire(row: AccessRequest) {
    return this.storage.transaction(async txn => {
      const current = await txn.get<AccessRequest>(REQUEST)
      const decision = backend.workspaceAccessExpireDecision<AccessRequest>({ current: current ?? null, row })
      if (decision.action === "none") return undefined
      if (decision.action === "existing") return decision.outcome ?? undefined
      if (!decision.record) return undefined
      await txn.put(REQUEST, decision.record)
      return "expired" as const
    })
  }

  async clear(): Promise<void> {
    await this.storage.transaction(async txn => {
      await txn.delete(REQUEST)
      const vault = createKeyValueVaultStore(txn)
      const credentials = await vault.listMetadata(this.namespace)
      await Promise.all(credentials.map(({ key }) => vault.delete(this.namespace, key)))
    })
  }
}

function workspaceCredential(requester: SlackAccessRequester, connection: WorkspaceStatusConnection) {
  return sha256Hex(backend.workspaceAccessCredentialInput({ requester, connection }))
}