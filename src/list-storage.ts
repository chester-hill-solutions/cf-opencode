/** Narrow optional list support without depending on the Conversation store shape. */
export interface ListStorage {
  list<T = unknown>(options?: { prefix?: string; limit?: number }): Promise<Map<string, T>>
}

export function hasList<T extends object>(storage: T | undefined): storage is T & ListStorage {
  if (!storage || !("list" in storage)) return false
  const candidate = storage as { list?: unknown }
  return typeof candidate.list === "function"
}
