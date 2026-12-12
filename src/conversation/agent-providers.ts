import { chatModelOptions, readCatalog, standardSignInMethods } from "../../runtime/opencode/provider-catalog"
import { parseConversationKey } from "../tenancy"
import { agentSettingsName } from "../vault"
import type { Env } from "../env"
import { AgentProviderStore, isProviderAccount, reconcileProviders, type ProviderClient, type ProviderSnapshot } from "../agent-provider-store"
import { providerPath, type ProviderCommand } from "../agent-provider-route"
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
  return data.map((integration): AgentIntegration => {
    const { id, name } = integration
    const entry = snapshot.credentials.find(item => item.integrationID === id)
    const flagged = integration.connections.some(item => item.type === "credential" && item.id === entry?.id && item.status?.status === "needs_auth")
    const expired = entry?.value.type === "oauth" && entry.value.expires <= Date.now()
    const connections: AgentIntegration["connections"] = []
    if (entry && entry.value.type !== "external") connections.push({ id: entry.id, type: entry.value.type, ...(flagged || expired ? { needsAuth: true } : {}) })
    const methods = standardSignInMethods(integration.methods).filter(method =>
      method.type === "key" || (id === "opencode" && method.id === "device"))
    return { id, name, methods, connections }
  }).filter(item => item.methods.length || item.connections.length)
}

async function models(client: ProviderClient) {
  // SDK model.list calls /api/model, the same live endpoint as control-server GET /models.
  const { data } = await readCatalog(() => client.model.list({ location }), page => page.data.length > 0)
  const models = chatModelOptions(data).filter(item => isTurnModel(item.ref))
  return result({ models })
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
  private queued = 0
  private retryAfter = 0

  constructor(private readonly store: AgentProviderStore, private readonly use: (fn: (client: ProviderClient) => Promise<Response>) => Promise<Response>, private readonly release: () => Promise<void>) {}

  static create(key: string | undefined, env: Env, use: AgentProviderAccount["use"], release: () => Promise<void>) {
    if (!isProviderAccount(key)) return
    const agent = parseConversationKey(key)
    if (!agent) throw new Error("invalid provider account")
    const store = new AgentProviderStore(env.SETTINGS.getByName(agentSettingsName(agent)), agent, env.VAULT_MASTER_KEY)
    return new AgentProviderAccount(store, use, release)
  }

  async fetch(request: Request) {
    if (new URL(request.url).pathname !== providerPath || request.method !== "POST") return result({ error: "Forbidden." }, 403)
    const command = await request.json<ProviderCommand>()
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
    return this.use(async client => {
      await reconcileProviders(client, snapshot, { pendingLabel: this.attempt?.label })
      if (command.operation === "models") return models(client)
      const data = await catalogue(client, snapshot)
      if (!("integrationID" in command)) return result({ data })
      const provider = data.find(item => item.id === command.integrationID)
      return this.connect(command, provider, client, snapshot)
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

  private async poll(command: Poll, snapshot: ProviderSnapshot) {
    const { operation, integrationID, attemptID, owner } = command
    const pending = this.attempt
    if (!pending || !sameAttempt(pending, { owner, integrationID, attemptID })) {
      return result({ status: "expired" }, operation === "status" ? 200 : 409)
    }
    const active = snapshot.credentials.find(item => item.integrationID === integrationID)
    if (active?.label === pending.label) return operation === "status" ? result({ status: "complete" }) : conflict()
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
