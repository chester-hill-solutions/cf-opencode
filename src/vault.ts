/**
 * Encrypted credential storage and the tenancy scope of one Settings DO.
 *
 * Uses the CHS vault package with a Durable Object storage backend, so provider
 * and GitHub credentials are encrypted at rest and never appear in settings
 * responses. A tenant conversation's vault workspace is `<tenant>:<agent>`,
 * derived from the Settings DO name; the legacy global DO keeps the
 * single-tenant default.
 */

import {
  Vault,
  createKeyValueVaultStore,
  type VaultKeyValueStorage,
} from "@chester-hill-solutions/vault/core"
import { parseConversationKey, tenancyMode, validAgentRef, type AgentRef, type TenancyEnv } from "./tenancy"

/** Only the environment fields credentials storage needs. */
export interface VaultEnv {
  VAULT_MASTER_KEY?: string
  WORKSPACE_ID?: string
}

/** The slice of a Settings DO handle a scoped caller needs. */
export interface SettingsHandle {
  fetch(input: Request | string | URL, init?: RequestInit): Promise<Response>
}

export interface SettingsEnv {
  SETTINGS: { getByName(name: string): SettingsHandle }
}

export const GITHUB_TOKEN_KEY = "github.token"
export const GITHUB_LOGIN_KEY = "github.login"

/** The one pre-tenancy Settings DO: onboarding, administration, check collector. */
const LEGACY_SETTINGS_NAME = "global"
/** The only conversation allowed to own the global DO once tenancy is strict. */
const PRE_TENANT_CONVERSATION = "onboarding"
/** Default agent the legacy global scope maps to during migration. */
export const DEFAULT_AGENT: AgentRef = { tenantID: "default", agentID: "default" }
// Same id alphabet as validTenantID(), which accepts upper case: a case
// mismatch here would silently send two agents to the shared default vault.
const AGENT_SETTINGS_NAME = /^tenant:([a-z0-9][a-z0-9_-]{0,63}):agent:([a-z0-9][a-z0-9_-]{0,63})$/i

/**
 * Public identity of the archive key for one master secret: a fingerprint, never
 * the secret. Stored with every archive so a rotation can pick the right key
 * instead of trial-decrypting a stream.
 */
export async function archiveKeyId(master: string, workspaceID: string): Promise<string> {
  const material = new TextEncoder().encode(`archive-key\n${workspaceID}\n${master}`)
  const digest = await crypto.subtle.digest("SHA-256", material)
  return [...new Uint8Array(digest).slice(0, 8)].map((byte) => byte.toString(16).padStart(2, "0")).join("")
}

/**
 * Legacy tenant key for non-Settings surfaces (archive encryption, import
 * scope). Single-tenant today; agent-scoped callers use {@link agentVaultWorkspace}.
 */
export function workspaceID(env: VaultEnv): string {
  return env.WORKSPACE_ID ?? "default"
}

/**
 * @legacy Allowlisted legacy surface: the single global Settings DO that
 * predates agent scoping. A bound tenant conversation never reaches it.
 */
export function legacySettings(env: SettingsEnv): SettingsHandle {
  return env.SETTINGS.getByName("global")
}

/** Settings DO name for one agent: `tenant:<tenant>:agent:<agent>`. */
export function agentSettingsName(agent: AgentRef): string {
  if (!validAgentRef(agent)) throw new Error("invalid tenant/agent id")
  return `tenant:${agent.tenantID}:agent:${agent.agentID}`
}

/** Vault workspace id for one agent: `<tenant>:<agent>`. */
export function agentVaultWorkspace(agent: AgentRef): string {
  if (!validAgentRef(agent)) throw new Error("invalid tenant/agent id")
  return `${agent.tenantID}:${agent.agentID}`
}

/** The agent a Settings DO name belongs to, or undefined for an unscoped DO. */
export function settingsAgent(name: string | undefined): AgentRef | undefined {
  const match = name ? AGENT_SETTINGS_NAME.exec(name) : null
  const tenantID = match?.[1]
  const agentID = match?.[2]
  if (!tenantID || !agentID) return undefined
  const agent: AgentRef = { tenantID, agentID }
  return validAgentRef(agent) ? agent : undefined
}

/**
 * Settings DO name owning one conversation's configuration. A namespaced
 * conversation is always agent-scoped. An un-namespaced one is the pre-tenant
 * onboarding conversation, or any conversation in the explicit legacy mode;
 * strict tenancy refuses everything else instead of reading the global DO.
 */
export function settingsNameForConversation(
  env: Pick<TenancyEnv, "TENANCY" | "TENANCY_MODE">,
  key: string | undefined,
): string {
  const agent = parseConversationKey(key)
  if (agent) return agentSettingsName(agent)
  // Onboarding is pre-tenant by design; everything else must carry an agent
  // once tenancy is strict instead of silently reading the global DO.
  if (key === PRE_TENANT_CONVERSATION || tenancyMode(env) === "legacy") return LEGACY_SETTINGS_NAME
  throw new Error("conversation is not bound to an agent; strict tenancy refuses global settings")
}

/** Settings DO handle for one conversation. */
export function conversationSettings(
  env: SettingsEnv & Pick<TenancyEnv, "TENANCY" | "TENANCY_MODE">,
  key: string | undefined,
): SettingsHandle {
  const name = settingsNameForConversation(env, key)
  return name === LEGACY_SETTINGS_NAME ? legacySettings(env) : env.SETTINGS.getByName(name)
}

/**
 * Agent that owns a conversation's account seed: the conversation's own agent;
 * for an un-namespaced conversation in strict mode the default agent (the
 * migration target of the legacy global scope); or undefined - the legacy
 * single-tenant seed - while tenancy is off.
 */
export function seedAgent(
  env: Pick<TenancyEnv, "TENANCY" | "TENANCY_MODE">,
  key: string | undefined,
): AgentRef | undefined {
  return parseConversationKey(key) ?? (tenancyMode(env) === "strict" ? DEFAULT_AGENT : undefined)
}

/**
 * Vault workspace of a Settings DO, derived only from its own name: an agent
 * DO gets `<tenant>:<agent>`, every other DO the legacy single-tenant
 * workspace. `WORKSPACE_ID` deliberately has no say here.
 */
export function settingsVaultWorkspace(name: string | undefined): string {
  const agent = settingsAgent(name)
  return agent ? agentVaultWorkspace(agent) : "default"
}

export function accountVault(env: VaultEnv, storage: VaultKeyValueStorage): Vault | undefined {
  const key = env.VAULT_MASTER_KEY
  if (!key) return undefined
  // The 0.2.0 vault validates the master key in its constructor and derives
  // the workspace key from it (HKDF input keying material).
  return new Vault(createKeyValueVaultStore(storage), key)
}
