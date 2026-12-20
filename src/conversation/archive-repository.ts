/** Metadata and body needed to read a stored conversation archive. */
export interface ArchiveObject extends ArchiveObjectInfo {
  readonly version: string
  readonly body: ReadableStream<Uint8Array>
}

export interface ArchiveObjectInfo {
  readonly key: string
  readonly size: number
  readonly customMetadata?: Record<string, string>
}

export interface ArchiveListPage {
  readonly objects: ArchiveObjectInfo[]
  readonly truncated: boolean
  readonly cursor?: string
}

/** Return a validated continuation cursor, rejecting malformed/cyclic pages. */
export function nextArchiveCursor(page: ArchiveListPage, seen: Set<string>): string | undefined {
  if (!page.truncated) return undefined
  const cursor = page.cursor
  if (typeof cursor !== "string" || cursor.length === 0 || seen.has(cursor)) {
    throw new Error("archive pagination returned an invalid continuation cursor")
  }
  seen.add(cursor)
  return cursor
}

/** The storage operations used by the conversation checkpoint stream. */
export interface ArchiveRepository {
  put(key: string, value: ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array, options?: { customMetadata?: Record<string, string> }): Promise<unknown>
  get(key: string): Promise<ArchiveObject | null>
  head(key: string): Promise<ArchiveObjectInfo | null>
  list(options: { prefix: string; cursor?: string }): Promise<ArchiveListPage>
  delete(key: string): Promise<void>
}
