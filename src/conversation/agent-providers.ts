import { chatModelOptions, readCatalog, standardSignInMethods } from "../../runtime/opencode/provider-catalog"
import { parseConversationKey } from "../tenancy"
import { agentSettingsName } from "../vault"
import type { Env } from "../env"
import { AgentProviderStore, isProviderAccount, reconcileProviders, type ProviderClient, type ProviderSnapshot } from "../agent-provider-store"
import { attachConnections, ProviderCatalogCache } from "./provider-catalog-cache"
import { providerRevisionHeader, providerPath, type ProviderCommand } from "../agent-provider-route"
import type { AgentIntegration, AgentOAuthAttempt } from "../agent-providers"
import { isDeviceCredential, renewDevice } from "./opencode-device"
import { isTurnModel } from "../turn-model"

const location = { directory: "/workspace" }
const headers = { "cache-control": "private, no-store" }

function result(data: unknown, status = 200) {
  return Response.json(data, { status, headers })
}

function conflict() {
  return result({ error: "The provider connection changed. Refresh before trying again." }, 409)
}

async function catalogue(client: ProviderClient, snapshot: ProviderSnapshot) {
  const { data } = await readCatalog(() => client.integration.list({ location }), page =>
    page.data.some(item => item.id === "opencode" && item.methods.some(method => method.type === "oauth" && method.id === "device")))
  const projected = data.map(integration => {
    const { id, name } = integration
    const entry = snapshot.credentials.find(item => item.integrationID === id)
    const flagged = integration.connections.some(item => item.type === "credential" && item.id === entry?.id && item.status?.status === "needs_auth")
    const methods = standardSignInMethods(integration.methods).filter(method =>
      method.type === "key" || (id === "opencode" && method.id === "device"))
    return { id, name, methods, needsAuth: flagged }
  })
  if (!projected.some(info => info.id === "opencode" && info.methods.some(method => method.id === "device"))) {
    throw new Error("incomplete provider catalogue")
  }
  return { data: projected }
}

async function models(client: ProviderClient) {
  // SDK model.list calls /api/model, the same live endpoint as control-server GET /models.
  const { data } = await readCatalog(() => client.model.list({ location }), page => page.data.length > 0)
  const models = chatModelOptions(data).filter(item => isTurnModel(item.ref))
  if (!models.length) throw new Error("incomplete model catalogue")
  return { models }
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

function sameAttempt(current: Attempt, input: Pick<Attempt, "owner" | "integrationID" | "attemptID">) {
  return current.owner === input.owner && current.integrationID === input.integrationID && current.attemptID === input.attemptID
}

function publicAttempt(data: AgentOAuthAttempt): AgentOAuthAttempt {
  const { attemptID, url, mode, instructions, paste, time: { created, expires } } = data
  const target = new URL(url)
  if (target.protocol !== "https:" || target.username || target.password || expires <= Date.now()) throw new Error("invalid sign-in link")
  return { attemptID, url, mode, instructions, paste, time: { created, expires } }
}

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
    if (new URL(request.url).pathname !== providerPath || request.method !== "POST") return result({ error: "Forbidden." }, 403)
    const command = await request.json<ProviderCommand>()
    if ((command.operation === "models" || command.operation === "integrations") && command.owner) {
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
      if (--this.queued === 0 && !this.attempt) await this.release().catch(() => undefined)
    }).catch(() => result({ error: "Could not confirm the provider state. Refresh and retry." }, 503))
    this.tail = run
    return run
  }

  private async load(command: ProviderCommand) {
    const saved = await this.store.load()
    if ("integrationID" in command || Date.now() < this.retryAfter) return saved
    try {
      return await renewDevice(this.store, saved)
    } catch {
      // Re-authentication and unrelated API keys must remain usable.
      this.retryAfter = Date.now() + 60_000
      return saved
    }
  }

  private async handle(command: ProviderCommand) {
    const snapshot = await this.load(command)
    if (command.operation === "refresh") return result({ revision: snapshot.revision })
    if (this.attempt && this.attempt.expires <= Date.now()) this.attempt = undefined
    if ("attemptID" in command) return this.poll(command, snapshot)
    if ("integrationID" in command) {
      const old = snapshot.credentials.find(item => item.integrationID === command.integrationID)
      if (old?.id !== command.replace) return conflict()
      await this.store.checkEncryption()
      if (command.operation === "disconnect") {
        await this.store.save(snapshot, command.integrationID)
        this.attempt = undefined
        return result({ ok: true })
      }
    }
    if ("integrationID" in command) return this.use(async client => {
      await reconcileProviders(client, snapshot, { pendingLabel: this.attempt?.label })
      const data = attachConnections(await catalogue(client, snapshot), snapshot)
      const provider = "data" in data ? data.data.find(item => item.id === command.integrationID) : undefined
      return this.connect(command, provider, client, snapshot)
    })
    return this.readCatalogue(command, snapshot)
  }

  private async readCatalogue(command: Extract<ProviderCommand, { operation: "models" | "integrations" }>, snapshot: ProviderSnapshot) {
    const cached = await this.cache.read(command, snapshot)
    if (cached) return result(cached)
    // Pending SDK credentials are staging data and cannot authorize model selection.
    if (this.attempt) return result({ error: "Finish signing in before refreshing." }, 409)
    return this.use(async client => {
      await reconcileProviders(client, snapshot)
      const metadata = command.operation === "models" ? await models(client) : await catalogue(client, snapshot)
      const payload = await this.cache.live(command, snapshot, metadata)
      return Response.json(payload, { headers: { ...headers, [providerRevisionHeader]: String(snapshot.revision) } })
    })
  }

  private async connect(command: Connect, provider: AgentIntegration | undefined, client: ProviderClient, snapshot: ProviderSnapshot) {
    const { integrationID, replace } = command
    if (!provider?.methods.some(method => method.type === command.operation &&
      (command.operation !== "oauth" || method.id === command.methodID))) return result({ error: "Provider method unavailable." }, 400)
    // A fresh label ties the SDK side effect to exactly this user action.
    const label = crypto.randomUUID()
    this.attempt = undefined
    if (command.operation === "key") {
      await client.integration.connect.key({ integrationID, location, label, key: command.key })
      await this.commit(client, snapshot, { id: integrationID, label, type: "key" })
      return result({ ok: true })
    }
    if (command.operation !== "oauth") return conflict()
    const { data } = await client.integration.oauth.connect({ integrationID, location, label, methodID: command.methodID })
    const attempt = publicAttempt(data)
    this.attempt = { integrationID, owner: command.owner, replace, attemptID: data.attemptID, expires: data.time.expires, label }
    return result(attempt)
  }

  private receipt(command: Poll, snapshot: ProviderSnapshot) {
    const committed = this.completed
    return committed && committed.expires > Date.now() && sameAttempt(committed, command) &&
      snapshot.credentials.some(entry => entry.label === committed.label && entry.integrationID === command.integrationID)
  }

  private recovered(command: Poll, pending: Attempt) {
    this.completed = pending
    this.attempt = undefined
    return command.operation === "status" ? result({ status: "complete" }) : conflict()
  }

  private async poll(command: Poll, snapshot: ProviderSnapshot) {
    const { operation, integrationID, attemptID, owner } = command
    if (this.receipt(command, snapshot)) {
      return operation === "status" ? result({ status: "complete" }) : conflict()
    }
    const pending = this.attempt
    if (!pending || !sameAttempt(pending, { owner, integrationID, attemptID })) {
      return result({ status: "expired" }, operation === "status" ? 200 : 409)
    }
    const active = snapshot.credentials.find(item => item.integrationID === integrationID)
    if (active?.label === pending.label) return this.recovered(command, pending)
    if (active?.id !== pending.replace) return conflict()
    return this.use(async client => {
      const input = { integrationID, attemptID, location }
      const oauth = client.integration.oauth
      if (operation === "cancel") {
        this.attempt = undefined
        await oauth.cancel(input)
        return result({ ok: true })
      }
      if (operation === "complete") {
        await oauth.complete({ ...input, code: command.code })
        return result({ ok: true })
      }
      const { data: { status } } = await oauth.status(input)
      if (status === "complete") {
        await this.commit(client, snapshot, { id: integrationID, label: pending.label, type: "oauth" })
        this.completed = { ...pending, expires: Date.now() + 300_000 }
        this.attempt = undefined
      }
      if (status === "expired" || status === "failed") this.attempt = undefined
      return result({ status })
    })
  }

  private async commit(client: ProviderClient, snapshot: ProviderSnapshot, { id, label, type }: { id: string; label: string; type: "key" | "oauth" }) {
    const entries = await client.credential.list()
    const saved = entries.find(item => item.integrationID === id && item.label === label && item.value.type === type)
    if (!saved || (type === "oauth" && !isDeviceCredential(saved))) throw new Error("OpenCode credential missing")
    await this.store.save(snapshot, id, saved)
  }
}
