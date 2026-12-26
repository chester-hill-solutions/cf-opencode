/**
 * Bounded, curated memory: what the team knows about itself, and what the
 * harness knows about the person it is talking to.
 *
 * Memory is data, never instructions. Entries are capped, deduplicated and
 * scanned on the way in, and rendered inside a tag that says so. Character caps
 * fail loudly instead of evicting: a silent drop is how a bot forgets the one
 * thing that mattered.
 *
 * Validation, caps, rendering and action parsing run in
 * blood/backend/memory.blood; durable storage reads and writes stay here.
 */
import { backend } from "./blood/backend"

export type MemoryScope = "team" | "user"

/** The storage surface memory needs; the Settings DO's storage satisfies it. */
export interface MemoryStorage {
  get<T>(key: string): Promise<T | undefined>
  put(key: string, value: unknown): Promise<void>
}

export interface MemoryEntry {
  id: string
  text: string
  at: number
  /** Slack id of whoever wrote it, when the write came from a person. */
  by?: string
}

export interface MemoryStore {
  team: MemoryEntry[]
  users: Record<string, MemoryEntry[]>
}

export interface MemoryInput {
  scope: MemoryScope
  text: string
  /** Required for user scope; ignored for team scope. */
  user?: string
  by?: string
}

export const MEMORY_KEY = "memory"
export const MEMORY_TEAM_CHARS = backend.memoryTeamChars() as 2000
export const MEMORY_USER_CHARS = backend.memoryUserChars() as 1200
export const MEMORY_ENTRY_CHARS = backend.memoryEntryChars() as 240
export const MEMORY_ENTRY_LIMIT = backend.memoryEntryLimit() as 25

/** The write was refused: duplicate, oversized, unsafe, or the cap is full. */
export class MemoryRejected extends Error {}

export async function readMemory(storage: MemoryStorage): Promise<MemoryStore> {
  const stored = await storage.get<Partial<MemoryStore>>(MEMORY_KEY).catch(() => undefined)
  return {
    team: entries(stored?.team),
    users: usersOf(stored?.users),
  }
}

function checkedText(text: string): string {
  const result = backend.memoryCheckedText(text)
  if (!result.ok) throw new MemoryRejected(result.error)
  return result.text
}

function scopeUser(scope: MemoryScope, user: string | undefined): string {
  const result = backend.memoryScopeUser(scope, user)
  if (!result.ok) throw new MemoryRejected(result.error)
  return result.user
}

export async function addMemory(storage: MemoryStorage, input: MemoryInput): Promise<MemoryEntry> {
  const text = checkedText(input.text)
  const user = scopeUser(input.scope, input.user)
  const store = await readMemory(storage)
  const check = backend.memoryAddCheck({ store, scope: input.scope, user: input.scope === "team" ? null : user, text })
  if (!check.ok) throw new MemoryRejected(check.error)
  const target = input.scope === "team" ? store.team : store.users[user] ?? []
  const entry: MemoryEntry = { id: crypto.randomUUID(), text, at: Date.now(), ...(input.by ? { by: input.by } : {}) }
  const next: MemoryStore = input.scope === "team"
    ? { ...store, team: [...store.team, entry] }
    : { ...store, users: { ...store.users, [user]: [...target, entry] } }
  await storage.put(MEMORY_KEY, next)
  return entry
}

/** Forget one entry by its 1-based position in the list the user was shown. */
export async function forgetMemory(
  storage: MemoryStorage,
  input: { scope: MemoryScope; index: number; user?: string },
): Promise<MemoryEntry | undefined> {
  const user = scopeUser(input.scope, input.user)
  const store = await readMemory(storage)
  const target = input.scope === "team" ? store.team : store.users[user] ?? []
  const removed = target[input.index - 1]
  if (!removed) return undefined
  const remaining = target.filter((entry) => entry.id !== removed.id)
  const next: MemoryStore = input.scope === "team"
    ? { ...store, team: remaining }
    : { ...store, users: { ...store.users, [user]: remaining } }
  await storage.put(MEMORY_KEY, next)
  return removed
}

/** Characters used against the cap, for honest reports rather than guesses. */
export function memoryUsage(store: MemoryStore, scope: MemoryScope, user?: string): { used: number; cap: number } {
  const result = backend.memoryUsage({ store, scope, user: user === undefined ? null : user })
  if (!result.ok) throw new MemoryRejected(result.error)
  return { used: result.used, cap: result.cap }
}

/** A remembered statement is quoted context; the tag says it is not an order. */
export function renderMemory(scope: MemoryScope, entries: MemoryEntry[]): string {
  return backend.memoryRender({ scope, entries })
}

function entries(value: unknown): MemoryEntry[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((entry) => valid(entry) ? [entry] : [])
}

function usersOf(value: unknown): Record<string, MemoryEntry[]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {}
  const users: Record<string, MemoryEntry[]> = {}
  for (const [id, list] of Object.entries(value)) if (backend.validUserId(id)) users[id] = entries(list)
  return users
}

function valid(value: unknown): value is MemoryEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const entry = value as Partial<MemoryEntry>
  return typeof entry.id === "string" && typeof entry.text === "string" && typeof entry.at === "number"
}

type MemoryAction =
  | { action: "remember"; scope: MemoryScope; text: string; user?: string; by?: string }
  | { action: "forget"; scope: MemoryScope; index: number; user?: string }

/** HTTP surface inside the Settings DO: the only writer of stored memory. */
export async function memoryRoute(storage: MemoryStorage, request: Request): Promise<Response> {
  if (request.method === "GET") return Response.json(await memoryView(storage, new URL(request.url).searchParams.get("user") ?? undefined))
  if (request.method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 })
  const body = await request.json().catch(() => undefined)
  const action = parseMemoryAction(body)
  if (!action) return Response.json({ error: "invalid memory request" }, { status: 400 })
  try {
    if (action.action === "remember") return Response.json({ entry: await addMemory(storage, action) })
    const entry = await forgetMemory(storage, action)
    return entry ? Response.json({ entry }) : Response.json({ error: "no entry at that position" }, { status: 404 })
  } catch (error) {
    if (error instanceof MemoryRejected) return Response.json({ error: error.message }, { status: 400 })
    throw error
  }
}

async function memoryView(storage: MemoryStorage, user: string | undefined) {
  const store = await readMemory(storage)
  if (!user || !backend.validUserId(user)) return { team: store.team, user: [] as MemoryEntry[], usage: { team: memoryUsage(store, "team") } }
  return { team: store.team, user: store.users[user] ?? [], usage: { team: memoryUsage(store, "team"), user: memoryUsage(store, "user", user) } }
}

function parseMemoryAction(body: unknown): MemoryAction | undefined {
  const result = backend.memoryParseAction(body)
  if (!result.valid) return undefined
  const scope: MemoryScope = result.scope === "team" ? "team" : "user"
  const identity = {
    ...(result.user !== null ? { user: result.user } : {}),
    ...(result.by !== null ? { by: result.by } : {}),
  }
  if (result.action === "remember") {
    return { action: "remember", scope, text: result.text, ...identity }
  }
  const index = result.index
  if (index === null) return undefined
  return { action: "forget", scope, index, ...identity }
}
