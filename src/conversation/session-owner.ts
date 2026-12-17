/** Durable marker separating embedded sessions from legacy task-VM sessions. */
export const SESSION_OWNER_KEY = "conversation:session-owner"
export const EMBEDDED_MARKER = { schemaVersion: 1, owner: "embedded" } as const

type SessionOwnerMarker = typeof EMBEDDED_MARKER
interface OwnerTransaction {
  get(key: string): Promise<unknown>
  list(options: { limit: number }): Promise<Map<string, unknown>>
  put(key: string, value: SessionOwnerMarker): Promise<void>
}

/** Raised when persisted session state cannot safely be assigned to this host. */
export class SessionOwnerError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "SessionOwnerError"
  }
}

/**
 * Claim an empty Conversation object for embedded execution, or preserve an
 * existing claim. A missing marker on a legacy native object remains native.
 */
export async function verifySessionOwner(
  storage: { transaction<T>(callback: (txn: OwnerTransaction) => Promise<T>): Promise<T> },
  embedded: boolean,
): Promise<void> {
  await storage.transaction(async txn => {
    const marker: unknown = await txn.get(SESSION_OWNER_KEY)
    if (marker !== undefined) {
      if (!isEmbeddedMarker(marker)) throw new SessionOwnerError("Conversation session owner marker is malformed or unsupported")
      if (!embedded) throw new SessionOwnerError("Embedded Conversation state cannot be opened by the native session host")
      return
    }

    if (!embedded) return
    const existing = await txn.list({ limit: 1 })
    if (existing.size !== 0) throw new SessionOwnerError("Existing unmarked Conversation state belongs to the legacy native session host")
    await txn.put(SESSION_OWNER_KEY, EMBEDDED_MARKER satisfies SessionOwnerMarker)
  })
}

function isEmbeddedMarker(value: unknown): value is SessionOwnerMarker {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const marker = value as Record<string, unknown>
  return Object.keys(marker).length === 2 && marker.schemaVersion === 1 && marker.owner === "embedded"
}

export function isEmbeddedSessionOwnerMetadata(key: string, value: unknown): boolean {
  return key === SESSION_OWNER_KEY && isEmbeddedMarker(value)
}
