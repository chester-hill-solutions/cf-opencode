/**
 * Signed browser-session binding for the hosted GitHub consent pilot.
 *
 * The Worker stamps an authenticated browser session onto a Conversation DO
 * request. The Conversation DO verifies the signature, binds it to the
 * conversation's agent and stores the signed token. Agent tool calls later use
 * only that stored binding; the GitHub connection DO still rechecks the live
 * session, current workspace role and agent scope on every action.
 */

import { activeBrowserAgent } from "./browser-agent-access"
import type { AuthActor } from "./auth-session"
import { constantTimeEqual, hmacSha256Hex } from "./control-auth"
import type { Env } from "./env"
import { parseConversationKey } from "./tenancy"

export const CREDENTIAL_CONSENT_SESSION_HEADER = "x-aboiteau-consent-session"
export const CREDENTIAL_CONSENT_SESSION_KEY = "credentialConsent:session"
export const CREDENTIAL_CONSENT_SESSION_TTL_MS = 5 * 60_000

export interface CredentialConsentSession {
  readonly schemaVersion: 1
  readonly conversationKey: string
  readonly userID: string
  readonly sessionID: string
  readonly tenantID: string
  readonly agentID: string
  readonly agentScope: string
  readonly issuedAt: number
  readonly expiresAt: number
}

const ID = /^[A-Za-z0-9_.:@-]{1,256}$/
const SESSION_KEYS = ["schemaVersion", "conversationKey", "userID", "sessionID", "tenantID", "agentID", "agentScope", "issuedAt", "expiresAt"]

function base64Url(bytes: Uint8Array): string {
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

function fromBase64Url(value: string): Uint8Array | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return undefined
  try {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4)
    const binary = atob(padded)
    return Uint8Array.from(binary, char => char.charCodeAt(0))
  } catch {
    return undefined
  }
}

async function validSignature(secret: string, payload: string, signature: string): Promise<boolean> {
  return constantTimeEqual(signature, await hmacSha256Hex(secret, payload))
}

function splitToken(token: string): [string, string] | undefined {
  const parts = token.split(".")
  if (parts.length !== 2) return undefined
  const [payload, signature] = parts
  return payload && signature ? [payload, signature] : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function safeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value)
}

function sessionId(value: unknown): string | undefined {
  return typeof value === "string" && ID.test(value) ? value : undefined
}

function sessionIdentity(record: Record<string, unknown>) {
  const userID = sessionId(record.userID)
  const sessionID = sessionId(record.sessionID)
  const tenantID = sessionId(record.tenantID)
  const agentID = sessionId(record.agentID)
  const agentScope = sessionId(record.agentScope)
  if (!userID || !sessionID || !tenantID || !agentID || !agentScope) return undefined
  return { userID, sessionID, tenantID, agentID, agentScope }
}

function parseSession(value: unknown): CredentialConsentSession | undefined {
  if (!isRecord(value)) return undefined
  if (Object.keys(value).length !== SESSION_KEYS.length || !SESSION_KEYS.every(key => Object.hasOwn(value, key))) return undefined
  if (value.schemaVersion !== 1 || typeof value.conversationKey !== "string") return undefined
  const identity = sessionIdentity(value)
  const issuedAt = value.issuedAt
  const expiresAt = value.expiresAt
  if (!identity || !safeInteger(issuedAt) || !safeInteger(expiresAt) || expiresAt <= issuedAt) return undefined
  return { schemaVersion: 1, conversationKey: value.conversationKey, ...identity, issuedAt, expiresAt }
}

function decodeJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    return undefined
  }
}

function sessionInWindow(session: CredentialConsentSession | undefined, now: number): session is CredentialConsentSession {
  return Boolean(session && session.expiresAt > now && session.issuedAt <= now + 30_000)
}

export async function signCredentialConsentSession(secret: string, session: CredentialConsentSession): Promise<string> {
  const payload = base64Url(new TextEncoder().encode(JSON.stringify(session)))
  return payload + "." + await hmacSha256Hex(secret, payload)
}

export async function verifyCredentialConsentSession(
  secret: string | undefined,
  token: string | undefined,
  now = Date.now(),
): Promise<CredentialConsentSession | undefined> {
  if (!secret || typeof token !== "string" || token.length > 2048) return undefined
  const pair = splitToken(token)
  if (!pair) return undefined
  const [payload, signature] = pair
  if (!await validSignature(secret, payload, signature)) return undefined
  const bytes = fromBase64Url(payload)
  if (!bytes) return undefined
  const session = parseSession(decodeJson(bytes))
  return sessionInWindow(session, now) ? session : undefined
}

export async function credentialConsentSessionHeaders(
  env: Env,
  request: Request,
  actor: AuthActor,
  conversationKey: string,
): Promise<Record<string, string> | undefined> {
  if (env.VAULT_GITHUB_CONSENT !== "1" || actor.kind !== "session" || !env.BETTER_AUTH_SECRET) return undefined
  const agent = parseConversationKey(conversationKey)
  if (!agent) return undefined
  const selection = await activeBrowserAgent(request, env, actor)
  if (selection instanceof Response || !selection.active) return undefined
  if (selection.active.tenantID !== agent.tenantID || selection.active.agentID !== agent.agentID) return undefined
  const issuedAt = Date.now()
  const session: CredentialConsentSession = {
    schemaVersion: 1,
    conversationKey,
    userID: actor.userID,
    sessionID: actor.sessionID,
    tenantID: agent.tenantID,
    agentID: agent.agentID,
    agentScope: selection.agentScope,
    issuedAt,
    expiresAt: issuedAt + CREDENTIAL_CONSENT_SESSION_TTL_MS,
  }
  return { [CREDENTIAL_CONSENT_SESSION_HEADER]: await signCredentialConsentSession(env.BETTER_AUTH_SECRET, session) }
}

/** Store the verified browser session for a Conversation DO; invalid headers fail closed. */
export async function captureCredentialConsentSession(
  env: Env,
  conversationKey: string | undefined,
  request: Request,
  storage: { put(key: string, value: unknown): Promise<void> },
): Promise<Response | undefined> {
  if (env.VAULT_GITHUB_CONSENT !== "1") return undefined
  const header = request.headers.get(CREDENTIAL_CONSENT_SESSION_HEADER)
  if (header === null) return undefined
  const session = await verifyCredentialConsentSession(env.BETTER_AUTH_SECRET, header)
  const agent = parseConversationKey(conversationKey)
  if (!session || session.conversationKey !== conversationKey || !agent || session.tenantID !== agent.tenantID || session.agentID !== agent.agentID) {
    return Response.json({ error: "invalid credential consent session" }, { status: 403, headers: { "cache-control": "private, no-store" } })
  }
  await storage.put(CREDENTIAL_CONSENT_SESSION_KEY, header)
  return undefined
}

/** Read the conversation's bound session; expired or wrong-agent records fail closed. */
export async function readCredentialConsentSession(
  env: Env,
  conversationKey: string | undefined,
  storage: { get<T>(key: string): Promise<T | undefined> },
): Promise<CredentialConsentSession | undefined> {
  const header = await storage.get<string>(CREDENTIAL_CONSENT_SESSION_KEY)
  const session = await verifyCredentialConsentSession(env.BETTER_AUTH_SECRET, header)
  const agent = parseConversationKey(conversationKey)
  return session && session.conversationKey === conversationKey && agent && session.tenantID === agent.tenantID && session.agentID === agent.agentID
    ? session : undefined
}
