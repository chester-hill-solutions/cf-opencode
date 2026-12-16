import { createHash } from "node:crypto"
import type { FakeDeployment, FakeKey } from "./fake-deployment"
import type { FakePreference } from "./fake-browser"

const json = (body: unknown, status = 200) => Response.json(body, { status })
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex")
const agentKey = (tenantID: string, agentID: string) => tenantID + ":" + agentID
const preferenceDefaults: FakePreference = {
  version: 1, workspaceBranch: "main", workspaceRepo: "", model: "opencode/deepseek-v4.1-flash",
  pollSeconds: 2, streaming: true, dailyBudgetUSD: 22,
}
interface FakeProviderAccount { id: string; integrationID: string; ciphertext: string }

function validBranch(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(value)
}

function validRepo(value: unknown): value is string {
  return typeof value === "string" && value.length <= 256
}

function validModel(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 192
}

function validPoll(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 2 && value <= 60
}

function validPreferenceFields(record: Record<string, unknown>): Record<string, unknown> | undefined {
  const { workspaceRepo, workspaceBranch, model, pollSeconds, streaming } = record
  const valid = validRepo(workspaceRepo) && validBranch(workspaceBranch) && validModel(model) &&
    validPoll(pollSeconds) && typeof streaming === "boolean"
  if (!valid) return undefined
  return { workspaceRepo, workspaceBranch, model, pollSeconds, streaming }
}

/** Synthetic admin/vault/provider/seed routes for the offline G1 suites. */
export class FakeAdminRoutes {
  readonly preferences = new Map<string, FakePreference>()
  readonly vault = new Map<string, Map<string, string>>()
  readonly providerAccounts = new Map<string, Map<string, FakeProviderAccount>>()

  constructor(
    private readonly deployment: FakeDeployment,
    private readonly r2: Map<string, string>,
  ) {}

  private authKey(request: Request): { key: FakeKey } | Response {
    const auth = this.deployment.auth(request)
    if (auth.kind === "denied") return auth.response
    if (auth.kind === "operator") return json({ error: "operator token not allowed", code: "operator_token_not_allowed" }, 403)
    return { key: auth.key }
  }

  private operatorOnly(request: Request): Response | undefined {
    const auth = this.deployment.auth(request)
    if (auth.kind === "operator") return undefined
    if (auth.kind === "denied") return auth.response
    return json({ error: "operator token required", code: "operator_required" }, 403)
  }

  private keyAgent(url: URL, key: FakeKey): { tenantID: string; agentID: string } | Response {
    return this.deployment.resolveKeyAgent(url.searchParams.get("agentID"), key)
  }

  preferencesRoute(request: Request, url: URL): Response | Promise<Response> {
    if (request.method !== "GET" && request.method !== "PUT") return json({ error: "method not allowed" }, 405)
    const auth = this.authKey(request)
    if (auth instanceof Response) return auth
    const agent = this.keyAgent(url, auth.key)
    if (agent instanceof Response) return agent
    if (request.method === "PUT" && !auth.key.capabilities.includes("settings:write")) {
      return json({ error: "insufficient capability", code: "insufficient_capability", capability: "settings:write" }, 403)
    }
    const id = agentKey(agent.tenantID, agent.agentID)
    const current = this.preferences.get(id) ?? { ...preferenceDefaults }
    if (request.method === "GET") return json({ ...current, tenantID: agent.tenantID, agentID: agent.agentID })
    return request.json().then(body => this.savePreference(body, id, current, agent))
  }

  private preferencePatch(body: unknown, current: FakePreference): Record<string, unknown> | Response {
    const record = typeof body === "object" && body !== null ? body as Record<string, unknown> : {}
    const editable = ["workspaceRepo", "workspaceBranch", "model", "pollSeconds", "streaming"] as const
    const expectedVersion = record.expectedVersion
    const versionOk = typeof expectedVersion === "number" && Number.isSafeInteger(expectedVersion)
    if (!editable.every(key => Object.hasOwn(record, key)) || !versionOk) {
      return json({ error: "Send the five editable preferences and their original version." }, 400)
    }
    if (expectedVersion !== current.version) {
      return json({ error: "These settings changed elsewhere. Reload the latest version before saving." }, 409)
    }
    const patch = validPreferenceFields(record)
    return patch ?? json({ error: "Invalid preferences update." }, 400)
  }

  private savePreference(body: unknown, id: string, current: FakePreference, agent: { tenantID: string; agentID: string }): Response {
    const patch = this.preferencePatch(body, current)
    if (patch instanceof Response) return patch
    const next: FakePreference = { ...current, ...patch, version: current.version + 1 } as FakePreference
    this.preferences.set(id, next)
    return json({ ...next, tenantID: agent.tenantID, agentID: agent.agentID })
  }

  private adminTarget(url: URL, kind: string): { id: string; tenantID: string; agentID: string; tail: string | undefined; length: number } | undefined {
    const parts = url.pathname.split("/").filter(Boolean)
    const tenantID = parts[2]
    const agentID = parts[4]
    if (!tenantID || !agentID || parts[5] !== kind) return undefined
    return { id: agentKey(tenantID, agentID), tenantID, agentID, tail: parts[6], length: parts.length }
  }

  private vaultMap(id: string): Map<string, string> {
    const existing = this.vault.get(id)
    if (existing) return existing
    const created = new Map<string, string>()
    this.vault.set(id, created)
    return created
  }

  /** Mirrors the narrow product operator vault write: POST /api/tenants/:id/secrets. */
  vaultRoute(request: Request, url: URL): Response | Promise<Response> {
    const parts = url.pathname.split("/").filter(Boolean)
    if (!(parts[0] === "api" && parts[1] === "tenants" && parts[3] === "secrets" && parts.length === 4)) {
      return json({ error: "not found" }, 404)
    }
    const auth = this.deployment.auth(request)
    if (auth.kind !== "operator") return json({ error: "unauthorized" }, 401)
    if (request.method !== "POST") return new Response("method not allowed", { status: 405, headers: { allow: "POST" } })
    const tenantID = parts[2] ?? ""
    if (!this.deployment.tenants.has(tenantID)) return json({ error: "not found" }, 404)
    return request.json().catch(() => null).then(body => this.operatorSecretPut(body, tenantID))
  }

  private operatorSecretPut(body: unknown, tenantID: string): Response {
    const record = typeof body === "object" && body !== null ? body as { key?: unknown; value?: unknown } : {}
    if (record.key !== "slack.client_secret") {
      return json({ error: "secret key is not writable by the operator" }, 403)
    }
    if (typeof record.value !== "string" || record.value.length === 0 || record.value.length > 2048) {
      return json({ error: "value must be a non-empty string of at most 2048 characters" }, 400)
    }
    const agentID = this.deployment.agentOrder.find(id => this.deployment.agents.get(id)?.tenantID === tenantID)
    if (!agentID) return json({ error: "tenant has no default agent" }, 409)
    this.vaultMap(agentKey(tenantID, agentID)).set(record.key, record.value)
    return json({ ok: true, key: record.key })
  }

  providerRoute(request: Request, url: URL): Response | Promise<Response> {
    const denied = this.operatorOnly(request)
    if (denied) return denied
    const target = this.adminTarget(url, "provider-accounts")
    if (!target) return json({ error: "not found" }, 404)
    const map = this.providerMap(target.id)
    if (target.length === 6) return this.providerList(request, map)
    if (target.tail !== undefined && request.method === "PUT") return request.json().then(body => this.providerPut(body, target.tail ?? "", map))
    return json({ error: "not found" }, 404)
  }

  private providerMap(id: string): Map<string, FakeProviderAccount> {
    const existing = this.providerAccounts.get(id)
    if (existing) return existing
    const created = new Map<string, FakeProviderAccount>()
    this.providerAccounts.set(id, created)
    return created
  }

  private providerList(request: Request, map: Map<string, FakeProviderAccount>): Response {
    if (request.method !== "GET") return json({ error: "not found" }, 404)
    return json({ accounts: [...map.values()].map(item => ({
      id: item.id, integrationID: item.integrationID, encrypted: true, ciphertext: item.ciphertext,
    })) })
  }

  private providerPut(body: unknown, accountID: string, map: Map<string, FakeProviderAccount>): Response {
    const record = body as { integrationID?: unknown; key?: unknown }
    if (typeof record.integrationID !== "string" || typeof record.key !== "string") return json({ error: "invalid account" }, 400)
    const ciphertext = "enc:" + sha256(record.key).slice(0, 32)
    map.set(accountID, { id: accountID, integrationID: record.integrationID, ciphertext })
    return json({ account: { id: accountID, integrationID: record.integrationID, encrypted: true, ciphertext } }, 201)
  }

  seedRoute(request: Request, url: URL): Response | Promise<Response> {
    const denied = this.operatorOnly(request)
    if (denied) return denied
    const target = this.adminTarget(url, "account-seeds")
    if (!target) return json({ error: "not found" }, 404)
    const prefix = "tenants/" + target.tenantID + "/agents/" + target.agentID + "/account/"
    if (target.length === 6) return this.seedList(request, prefix)
    if (target.tail === "probe") return this.seedProbe(request, prefix)
    if (target.tail !== undefined && request.method === "PUT") return request.json().then(body => this.seedPut(body, prefix, this.r2))
    return json({ error: "not found" }, 404)
  }

  private seedList(request: Request, prefix: string): Response {
    if (request.method !== "GET") return json({ error: "not found" }, 404)
    return json({ objects: [...this.r2.keys()].filter(key => key.startsWith(prefix)) })
  }

  private seedProbe(request: Request, prefix: string): Promise<Response> | Response {
    if (request.method !== "POST") return json({ error: "not found" }, 404)
    return request.json().then(body => {
      const marker = (body as { marker?: unknown }).marker
      if (typeof marker !== "string") return json({ present: false })
      return json({ present: this.r2.has(prefix + "state-" + sha256(marker).slice(0, 8) + ".tar.gz") })
    })
  }

  private seedPut(body: unknown, prefix: string, store: Map<string, string>): Response {
    const marker = (body as { marker?: unknown }).marker
    if (typeof marker !== "string") return json({ error: "invalid seed" }, 400)
    const key = prefix + "state-" + sha256(marker).slice(0, 8) + ".tar.gz"
    store.set(key, "enc:" + Buffer.from(marker).reverse().toString("base64"))
    return json({ ok: true, key, encrypted: true }, 201)
  }
}
