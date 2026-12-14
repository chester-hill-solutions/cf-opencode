import { z } from "zod"
import { KEY_PATTERN } from "./conversation-key"
import type { Env } from "./env"
import { recentRequestLimit as limit } from "./recent-requests"
import { agentKeyPrefix, parseConversationKey, type AgentRef } from "./tenancy"
import { TURN_KEY_WINDOW_MS } from "./turn-policy"
import { agentSettingsName, settingsAgent } from "./vault"

// Hints only. Every result still needs an exact creator match on the canonical
// turn or receipt. Never expose the index itself through a Worker route.
export const recentIndexPrefix = "recent:"
const recentIndexPath = "/recent-request-index"
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const key = z.string().regex(KEY_PATTERN)
const candidate = z.strictObject({ conversation: key, fingerprint: digest })
const page = z.strictObject({ candidates: z.array(candidate).max(limit), limited: z.boolean() })
const command = z.discriminatedUnion("action", [
  candidate.extend({ action: z.literal("remember"), creator: digest }),
  z.strictObject({ action: z.literal("list"), creator: digest }),
  z.strictObject({ action: z.literal("forget"), conversation: key }),
])
type Command = z.infer<typeof command>

function inScope(agent: AgentRef, conversation: string) {
  const prefix = agentKeyPrefix(agent)
  return conversation.startsWith(prefix) && conversation.length > prefix.length
}

async function call(env: Env, agent: AgentRef, body: Command) {
  const settings = env.SETTINGS.getByName(recentIndexPrefix + agentSettingsName(agent))
  const response = await settings.fetch("https://settings" + recentIndexPath, {
    method: "POST", body: JSON.stringify(body),
  })
  if (response.status !== (body.action === "list" ? 200 : 204)) throw new Error("Request index unavailable")
  return response
}

export async function rememberCandidate(env: Env, agent: AgentRef, creator: string,
  ...[conversation, fingerprint]: [conversation: string, fingerprint: string]) {
  await call(env, agent, { action: "remember", creator, conversation, fingerprint })
}

export async function forgetCandidates(env: Env, conversation: string) {
  const agent = parseConversationKey(conversation)
  if (agent) await call(env, agent, { action: "forget", conversation })
}

export async function listCandidates(env: Env, agent: AgentRef, creator: string) {
  const response = await call(env, agent, { action: "list", creator })
  const result = page.safeParse(await response.json())
  if (!result.success || !result.data.candidates.every(row => inScope(agent, row.conversation))) {
    throw new Error("Invalid request index")
  }
  return result.data
}

function initialized(sql: SqlStorage) {
  return sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recent_request'").toArray().length > 0
}

function initialize(sql: SqlStorage) {
  sql.exec(`CREATE TABLE recent_request (
    id INTEGER PRIMARY KEY, creator TEXT NOT NULL, conversation TEXT NOT NULL,
    fingerprint TEXT NOT NULL, expires INTEGER NOT NULL,
    UNIQUE(creator, conversation, fingerprint)
  );
  CREATE INDEX recent_creator ON recent_request(creator, id);
  CREATE INDEX recent_expiry ON recent_request(expires);
  CREATE INDEX recent_conversation ON recent_request(conversation)`)
}

function remember(sql: SqlStorage, input: Extract<Command, { action: "remember" }>, now: number) {
  const { creator, conversation, fingerprint } = input
  sql.exec("DELETE FROM recent_request WHERE creator=? AND expires<=?", creator, now)
  sql.exec(`INSERT INTO recent_request (creator, conversation, fingerprint, expires)
    VALUES (?, ?, ?, ?) ON CONFLICT(creator, conversation, fingerprint) DO NOTHING`,
    creator, conversation, fingerprint, now + TURN_KEY_WINDOW_MS)
  // Keep one extra row to signal truncation. Row IDs order even simultaneous
  // writes, and duplicate inserts change neither the order nor the deadline.
  sql.exec(`DELETE FROM recent_request WHERE id IN (
    SELECT id FROM recent_request WHERE creator=? ORDER BY id DESC LIMIT 1 OFFSET ?)`, creator, limit + 1)
}

function list(sql: SqlStorage, creator: string) {
  const rows = initialized(sql) ? sql.exec(`SELECT conversation, fingerprint FROM recent_request
    WHERE creator=? AND expires>? ORDER BY id DESC LIMIT ?`, creator, Date.now(), limit + 1).toArray() : []
  return Response.json({ candidates: rows.slice(0, limit), limited: rows.length > limit })
}

// Only dedicated recent: objects own these alarms. Provider jobs and Slack
// intake have separate Settings names and retain their own handlers.
export function updateCandidates(storage: Pick<DurableObjectStorage, "sql" | "transaction">,
  input?: Exclude<Command, { action: "list" }>) {
  return storage.transaction(async txn => {
    const sql = storage.sql
    if (!initialized(sql)) {
      if (input?.action !== "remember") return
      initialize(sql)
    }
    if (!input) sql.exec(`DELETE FROM recent_request WHERE id IN (
      SELECT id FROM recent_request WHERE expires<=? ORDER BY expires LIMIT 128)`, Date.now())
    else if (input.action === "forget") sql.exec("DELETE FROM recent_request WHERE conversation=?", input.conversation)
    else remember(sql, input, Date.now())
    const [next] = sql.exec<{ expires: number }>("SELECT expires FROM recent_request ORDER BY expires LIMIT 1").toArray()
    if (next) await txn.setAlarm(next.expires)
    else await txn.deleteAlarm()
  })
}

export async function recentIndexRoute(request: Request, ctx: DurableObjectState) {
  const agent = settingsAgent(ctx.id.name?.slice(recentIndexPrefix.length))
  if (!agent || request.method !== "POST" || new URL(request.url).pathname !== recentIndexPath) {
    return new Response(null, { status: 403 })
  }
  const input = command.safeParse(await request.json().catch(() => null))
  if (!input.success) return new Response(null, { status: 400 })
  if (input.data.action === "list") return list(ctx.storage.sql, input.data.creator)
  if (!inScope(agent, input.data.conversation)) return new Response(null, { status: 403 })
  await updateCandidates(ctx.storage, input.data)
  return new Response(null, { status: 204 })
}
