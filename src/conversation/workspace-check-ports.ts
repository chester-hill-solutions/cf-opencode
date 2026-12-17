import type { KeyValueStorage } from "../state"

export interface CheckRows extends KeyValueStorage {
  list<T = unknown>(options: { prefix: string; limit?: number }): Promise<Map<string, T>>
}

interface CheckObject {
  size: number
  etag: string
  customMetadata?: Record<string, string>
}

type Body = CheckObject & { body: ReadableStream<Uint8Array> }

export interface CheckPersistence {
  storage: CheckRows & {
    transaction<T>(run: (rows: CheckRows) => Promise<T>): Promise<T>
  }
  checkpoints: {
    cryptoKey(): Promise<CryptoKey | undefined>
    keyId(): Promise<string | undefined>
    decryptBody(body: ReadableStream, encrypted: boolean, metadata?: { keyId?: string }): Promise<ReadableStream>
  }
  bucket: {
    get(key: string): Promise<Body | null>
    get(key: string, options: { onlyIf: { etagMatches: string } }): Promise<Body | CheckObject | null>
    put(key: string, value: ArrayBuffer | Uint8Array | ReadableStream, options: {
      customMetadata: Record<string, string>
      onlyIf?: { etagDoesNotMatch: string }
    }): Promise<unknown>
  }
}
