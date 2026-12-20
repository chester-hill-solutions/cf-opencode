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

/** The storage operations used by the conversation checkpoint stream. */
export interface ArchiveRepository {
  put(key: string, value: ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array, options?: { customMetadata?: Record<string, string> }): Promise<unknown>
  get(key: string): Promise<ArchiveObject | null>
  head(key: string): Promise<ArchiveObjectInfo | null>
  list(options: { prefix: string; cursor?: string }): Promise<ArchiveListPage>
  delete(key: string): Promise<void>
}
