export interface SettingsInventoryPage {
  prefix: string
  limit: number
  /** Exclusive key in the same prefix and transaction. */
  startAfter?: string
}

export interface SettingsInventoryReader {
  list<T = unknown>(options: { prefix?: string; limit?: number }): Promise<Map<string, T>>
  /** A short page may have a successor. Only an empty page ends the scan. */
  listPage?<T = unknown>(options: SettingsInventoryPage): Promise<Map<string, T>>
}

export class SettingsInventoryUnavailable extends Error {
  constructor() {
    super("Settings inventory could not be read completely")
    this.name = "SettingsInventoryUnavailable"
  }
}

const PAGE_SIZE = 256
const STRICT_LIST_LIMIT = 1000
const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

// Durable Object keys and SQLite BINARY text use UTF-8 order, unlike JS string comparisons.
function follows(previous: Uint8Array, next: Uint8Array): boolean {
  for (const [index, byte] of previous.entries()) {
    const other = next[index]
    if (other === undefined) return false
    if (byte !== other) return byte < other
  }
  return previous.length < next.length
}

function checkedBytes(key: string, prefix: string) {
  if (typeof key !== "string" || !key.startsWith(prefix) || key.includes("\0")) throw new SettingsInventoryUnavailable()
  const bytes = encoder.encode(key)
  if (decoder.decode(bytes) !== key) throw new SettingsInventoryUnavailable()
  return bytes
}

function pageEnd(rows: Map<string, unknown>, prefix: string, startAfter?: string): string {
  let previous = startAfter === undefined ? undefined : encoder.encode(startAfter)
  let last: string | undefined
  for (const key of rows.keys()) {
    const bytes = checkedBytes(key, prefix)
    if (previous && !follows(previous, bytes)) throw new SettingsInventoryUnavailable()
    previous = bytes
    last = key
  }
  if (last === undefined) throw new SettingsInventoryUnavailable()
  return last
}

async function strictInventory<T>(transaction: SettingsInventoryReader, prefix: string) {
  try {
    const rows = await transaction.list<T>({ prefix, limit: STRICT_LIST_LIMIT })
    if (rows instanceof Map && rows.size < STRICT_LIST_LIMIT) return rows
  } catch {
    // Strict SQLite lists reject overflow instead of returning a saturated map.
  }
  throw new SettingsInventoryUnavailable()
}

/** Consume inside the caller's transaction. Never authorize from a partial scan. */
export async function* settingsInventoryPages<T = unknown>(
  transaction: SettingsInventoryReader,
  prefix: string,
): AsyncGenerator<Map<string, T>> {
  if (!transaction.listPage) {
    const rows = await strictInventory<T>(transaction, prefix)
    if (!rows.size) return
    // A complete legacy inventory has no cursor and may use insertion order.
    for (const key of rows.keys()) checkedBytes(key, prefix)
    yield rows
    return
  }
  // The generator serializes next() calls, so each read uses the last validated cursor.
  const listPage = transaction.listPage.bind(transaction)
  const request: SettingsInventoryPage = { prefix, limit: PAGE_SIZE }
  const pages: AsyncIterableIterator<Map<string, T>> = {
    [Symbol.asyncIterator]() { return this },
    async next() {
      let rows: Map<string, T>
      try {
        rows = await listPage<T>({ ...request })
      } catch {
        throw new SettingsInventoryUnavailable()
      }
      if (!(rows instanceof Map) || rows.size > PAGE_SIZE) throw new SettingsInventoryUnavailable()
      if (!rows.size) return { done: true, value: undefined }
      request.startAfter = pageEnd(rows, prefix, request.startAfter)
      return { done: false, value: rows }
    },
  }
  yield* pages
}
