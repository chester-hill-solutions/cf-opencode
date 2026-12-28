import { readCatalog } from "../../runtime/opencode/provider-catalog"
import { parseConversationKey } from "../tenancy"
import { agentSettingsName } from "../vault"
import type { Env } from "../env"
import { AgentProviderStore, isProviderAccount, reconcileProviders, type ProviderClient, type ProviderSnapshot } from "../agent-provider-store"
import { attachConnections, ProviderCatalogCache } from "./provider-catalog-cache"
import { providerRevisionHeader, providerPath, type ProviderCommand } from "../agent-provider-route"
import type { AgentIntegration, AgentModel } from "../agent-providers"
import { renewDevice } from "./opencode-device"
import { agentProvidersBackend as backend } from "../blood/api-agent-providers"
import type { CredentialEntry } from "@opencode/client"

const location = { directory: "/workspace" }
const headers = { "cache-control": "private, no-store" }

type CatalogueData = Omit<AgentIntegration, "connections"> & { needsAuth?: boolean }
type AttachedCatalogue = { models: AgentModel[] } | { data: AgentIntegration[] }

function result(data: unknown, status = 200) {
  return Response.json(data, { status, headers })
}

function replyPlan(plan: { status: number; body: string }) {
  return Response.json(JSON.parse(plan.body), { status: plan.status, headers })
}

async function catalogue(client: ProviderClient, snapshot: ProviderSnapshot) {
  const { data } = await readCatalog(() => client.integration.list({ location }), page =>
    backend.agentProvidersPageReady({ kind: "integrations", data: page.data }))
  const projected = backend.agentProvidersProjectCatalogue<CatalogueData>({ data, credentials: snapshot.credentials })
  if (!projected.ok) throw new Error(projected.error)
  return { data: projected.data }
}

async function models(client: ProviderClient) {
  // SDK model.list calls /api/model, the same live endpoint as control-server GET /models.
  const { data } = await readCatalog(() => client.model.list({ location }), page =>
    backend.agentProvidersPageReady({ kind: "models", data: page.data }))
  const projected = backend.agentProvidersProjectModels<AgentModel>({ data })
  if (!projected.ok) throw new Error(projected.error)
  return { models: projected.models }
}

type Attempt = {
  integrationID: string
  owner: string
  replace?: string
  attemptID: string
  expires: number
  label: string
}
type Connect = Extract<ProviderCommand, { operation: "key" | "oauth" | "disconnect" }>
type Poll = Extract<ProviderCommand, { attemptID: string }>

/** An isolated per-agent OpenCode runtime handles native sign-in. Its local credential
 * database is staging only. An SDK side effect is never a durable acknowledgement. */
export class AgentProviderAccount {
  private tail: Promise<unknown> = Promise.resolve()
  private attempt?: Attempt
  private completed?: Attempt
  private readonly flights = new Map<string, Promise<{ text: string; status: number }>>()
  private queued = 0
  private retryAfter = 0

  constructor(private readonly store: AgentProviderStore, private readonly use: (fn: (client: ProviderClient) => Promise<Response>) => Promise<Response>, private readonly release: () => Promise<void>, private readonly cache = new ProviderCatalogCache()) {}

  static create(ctx: DurableObjectState, env: Env, use: AgentProviderAccount["use"], release: () => Promise<void>) {
    const key = ctx.id.name
    if (!isProviderAccount(key)) return
    const agent = parseConversationKey(key)
    if (!agent) throw new Error("invalid provider account")
    const store = new AgentProviderStore(env.SETTINGS.getByName(agentSettingsName(agent)), agent, env.VAULT_MASTER_KEY)
    return new AgentProviderAccount(store, use, release, new ProviderCatalogCache(ctx.storage))
  }

  async fetch(request: Request) {
    const gate = backend.agentProvidersFetchGate({
      pathname: new URL(request.url).pathname,
      method: request.method,
      providerPath,
    })
    if (gate.action === "reply") return replyPlan(gate)
    const command = await request.json<ProviderCommand>()
    if (backend.agentProvidersBrowseCommand({ command })) {
      return this.browse(command)
    }
    // A mutation separates batches, including a mutation already waiting in the queue.
    this.flights.clear()
    return this.enqueue(command)
  }

  private async browse(command: ProviderCommand) {
    const key = JSON.stringify(command)
    let flight = this.flights.get(key)
    if (!flight) {
      flight = this.enqueue(command).then(async response => ({ status: response.status, text: await response.text() }))
        .finally(() => { if (this.flights.get(key) === flight) this.flights.delete(key) })
      this.flights.set(key, flight)
    }
    // A Response stream cannot be shared across Durable Object requests.
    const { text, status } = await flight
    return new Response(text, { status, headers: { ...headers, "content-type": "application/json" } })
  }

  private enqueue(command: ProviderCommand) {
    this.queued++
    const run = this.tail.then(() => this.handle(command)).finally(async () => {
      const after = backend.agentProvidersQueueAfter({ queued: this.queued, hasAttempt: Boolean(this.attempt) })
      this.queued = after.queued
      if (after.release) await this.release().catch(() => undefined)
    }).catch(() => replyPlan(backend.agentProvidersFailureReply()))
    this.tail = run
    return run
  }

  private async load(command: ProviderCommand) {
    const saved = await this.store.load()
    if (!backend.agentProvidersLoadGate({ command, now: Date.now(), retryAfter: this.retryAfter })) return saved
    try {
      return await renewDevice(this.store, saved)
    } catch {
      // Re-authentication and unrelated API keys must remain usable.
      this.retryAfter = backend.agentProvidersRenewRetryAt({ now: Date.now() }).retryAfter
      return saved
    }
  }

  private async handle(command: ProviderCommand) {
    const snapshot = await this.load(command)
    const plan = backend.agentProvidersHandlePlan({ command, snapshot, now: Date.now(), attempt: this.attempt ?? null })
    if (plan.action === "refresh") return replyPlan(plan)
    this.attempt = (plan.attempt ?? undefined) as Attempt | undefined
    if (plan.action === "conflict") return replyPlan(plan)
    if (plan.action === "disconnect" || plan.action === "connect") {
      if (plan.checkEncryption) await this.store.checkEncryption()
      if (plan.action === "disconnect") {
        await this.store.save(snapshot, plan.integrationID)
        this.attempt = undefined
        return replyPlan(plan)
      }
      return this.use(async client => {
        await reconcileProviders(client, snapshot, { pendingLabel: plan.pendingLabel ?? undefined })
        const data = attachConnections(await catalogue(client, snapshot), snapshot)
        return this.connect(command as Connect, data, client, snapshot)
      })
    }
    if (plan.action === "poll") return this.poll(command as Poll, snapshot)
    return this.readCatalogue(command as Extract<ProviderCommand, { operation: "models" | "integrations" }>, snapshot)
  }

  private async readCatalogue(command: Extract<ProviderCommand, { operation: "models" | "integrations" }>, snapshot: ProviderSnapshot) {
    const cached = await this.cache.read(command, snapshot)
    if (cached) return result(cached)
    const plan = backend.agentProvidersReadPlan({ command, hasAttempt: Boolean(this.attempt) })
    if (plan.action === "reply") return replyPlan(plan)
    return this.use(async client => {
      await reconcileProviders(client, snapshot)
      const metadata = plan.kind === "models" ? await models(client) : await catalogue(client, snapshot)
      const payload = await this.cache.live(command, snapshot, metadata)
      return Response.json(payload, { headers: { ...headers, [providerRevisionHeader]: String(snapshot.revision) } })
    })
  }

  private async connect(command: Connect, attached: AttachedCatalogue, client: ProviderClient, snapshot: ProviderSnapshot) {
    const plan = backend.agentProvidersConnectPlan({ command, catalogue: attached })
    if (plan.action === "unavailable") return replyPlan(plan)
    // A fresh label ties the SDK side effect to exactly this user action.
    const label = crypto.randomUUID()
    if (plan.clearAttempt) this.attempt = undefined
    const { integrationID } = command
    if (plan.action === "conflict") return replyPlan(plan)
    if (plan.action === "key") {
      await client.integration.connect.key({
        integrationID, location, label, key: (command as Extract<ProviderCommand, { operation: "key" }>).key,
      })
      await this.commit(client, snapshot, { id: integrationID, label, type: "key" })
      return replyPlan(plan)
    }
    const { data } = await client.integration.oauth.connect({
      integrationID, location, label, methodID: (command as Extract<ProviderCommand, { operation: "oauth" }>).methodID,
    })
    const target = new URL(data.url)
    const oauth = backend.agentProvidersOauthResult({
      command,
      attempt: data,
      protocol: target.protocol,
      username: target.username,
      password: target.password,
      now: Date.now(),
      label,
    })
    if (!oauth.ok) throw new Error(oauth.error)
    this.attempt = oauth.attempt as Attempt
    return replyPlan(oauth)
  }

  private async poll(command: Poll, snapshot: ProviderSnapshot) {
    const plan = backend.agentProvidersPollPlan({
      command,
      snapshot,
      now: Date.now(),
      attempt: this.attempt ?? null,
      completed: this.completed ?? null,
    })
    if (plan.action === "recovered") {
      this.completed = plan.completed as Attempt
      this.attempt = undefined
      return replyPlan(plan)
    }
    if (plan.action === "cancel") {
      return this.use(async client => {
        if (plan.clearAttempt) this.attempt = undefined
        await client.integration.oauth.cancel({
          integrationID: command.integrationID,
          attemptID: command.attemptID,
          location,
        })
        return replyPlan(plan)
      })
    }
    if (plan.action === "complete") {
      return this.use(async client => {
        await client.integration.oauth.complete({
          integrationID: command.integrationID,
          attemptID: command.attemptID,
          location,
          code: command.code,
        })
        return replyPlan(plan)
      })
    }
    if (plan.action === "status") {
      return this.use(async client => {
        const { data: { status } } = await client.integration.oauth.status({
          integrationID: command.integrationID,
          attemptID: command.attemptID,
          location,
        })
        const outcome = backend.agentProvidersPollStatus({ status, pending: plan.pending, now: Date.now() })
        if (outcome.commit) {
          await this.commit(client, snapshot, {
            id: plan.integrationID,
            label: (plan.pending as Attempt).label,
            type: "oauth",
          })
        }
        if (outcome.setCompleted) this.completed = outcome.completed as Attempt
        if (outcome.clearAttempt) this.attempt = undefined
        return replyPlan(outcome)
      })
    }
    return replyPlan(plan)
  }

  private async commit(client: ProviderClient, snapshot: ProviderSnapshot, { id, label, type }: { id: string; label: string; type: "key" | "oauth" }) {
    const entries = await client.credential.list()
    const plan = backend.agentProvidersCommitPlan<CredentialEntry>({ entries, id, label, type })
    if (!plan.ok) throw new Error(plan.error)
    await this.store.save(snapshot, id, plan.credential)
  }
}
