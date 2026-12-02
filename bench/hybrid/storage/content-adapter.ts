import type { ContentAdapter, ContentHead, ContentPublication, ContentRecord } from "@chester-hill-solutions/stow-s3/project"

// Bounded comparison fixture. Each DO has its own catalogue and R2 key prefix.
// Immutable blobs may outlive a failed publication. This probe retains them.
export class ObjectContentAdapter implements ContentAdapter {
  private readonly sql: SqlStorage
  constructor(private readonly storage: DurableObjectStorage, private readonly bucket: R2Bucket, private readonly prefix: string) {
    this.sql = storage.sql
  }

  async open(namespace: string) {
    if (namespace !== "fixture") throw new Error("unexpected workspace")
    this.sql.exec("CREATE TABLE IF NOT EXISTS heads (name TEXT PRIMARY KEY, generation INTEGER, record_id TEXT)")
    this.sql.exec("CREATE TABLE IF NOT EXISTS records (id TEXT PRIMARY KEY, metadata BLOB, contents TEXT, refs TEXT)")
    this.sql.exec("CREATE TABLE IF NOT EXISTS chunks (hash TEXT PRIMARY KEY, size INTEGER)")
    this.sql.exec("CREATE TABLE IF NOT EXISTS stages (stage TEXT, hash TEXT, PRIMARY KEY(stage,hash))")
    this.sql.exec("CREATE TABLE IF NOT EXISTS pins (name TEXT, lifetime TEXT, ids TEXT, PRIMARY KEY(name,lifetime))")
    this.sql.exec("DELETE FROM pins WHERE lifetime='handle'")
  }

  private head(name: string): ContentHead {
    const [row] = this.sql.exec<{generation:number;recordId:string}>("SELECT generation,record_id AS recordId FROM heads WHERE name=?", name)
    return { name, generation: row?.generation ?? 0, recordId: row?.recordId ?? null }
  }
  async getHead(name: string) { return this.head(name) }
  async getRecord(id: string): Promise<ContentRecord | null> {
    const [row] = this.sql.exec<{metadata:ArrayBuffer;contents:string;refs:string}>("SELECT metadata,contents,refs FROM records WHERE id=?", id)
    return row ? { id, metadata: new Uint8Array(row.metadata), contents: JSON.parse(row.contents), references: JSON.parse(row.refs) } : null
  }
  async listRecords({ after = "", limit = 100 } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error("invalid page limit")
    const ids = this.sql.exec<{id:string}>("SELECT id FROM records WHERE id>? ORDER BY id LIMIT ?", after, limit + 1).toArray()
    const records = await Promise.all(ids.slice(0, limit).map(async ({ id }) => {
      const record = await this.getRecord(id)
      if (!record) throw new Error("listed record is missing")
      return record
    }))
    return { records, next: ids.length > limit ? records.at(-1)?.id : undefined }
  }
  async getChunk(hash: string) {
    const blob = await this.bucket.get(this.prefix + hash)
    return blob ? new Uint8Array(await blob.arrayBuffer()) : null
  }
  async stageChunk(stage: string, hash: string, bytes: Uint8Array) {
    const data = new Uint8Array(bytes)
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data))
    if (Array.from(digest, b => b.toString(16).padStart(2, "0")).join("") !== hash) throw new Error("chunk digest mismatch")
    await this.bucket.put(this.prefix + hash, data, { onlyIf: { etagDoesNotMatch: "*" } })
    this.storage.transactionSync(() => {
      this.sql.exec("INSERT OR IGNORE INTO chunks VALUES(?,?)", hash, data.length)
      this.sql.exec("INSERT OR IGNORE INTO stages VALUES(?,?)", stage, hash)
    })
  }
  async releaseStage(stage: string) { this.sql.exec("DELETE FROM stages WHERE stage=?", stage) }
  async listStages() { return this.sql.exec<{stage:string}>("SELECT DISTINCT stage FROM stages ORDER BY stage").toArray().map(r => r.stage) }

  async publish({head, expectedGeneration, record, additionalRecords = [], stageId}: ContentPublication) {
    return this.storage.transactionSync(() => {
      if (this.head(head).generation !== expectedGeneration) throw new Error("content head generation conflict")
      for (const row of [...additionalRecords, record]) this.insertRecord(row)
      for (const row of [...additionalRecords, record]) for (const ref of row.references) this.requireRecord(ref)
      this.sql.exec("INSERT OR REPLACE INTO heads VALUES(?,?,?)", head, expectedGeneration + 1, record.id)
      this.sql.exec("DELETE FROM stages WHERE stage=?", stageId)
      return this.head(head)
    })
  }
  private insertRecord(record: ContentRecord) {
    for (const content of record.contents) {
      for (const chunk of content.chunks) {
        if (!this.sql.exec("SELECT 1 FROM chunks WHERE hash=? AND size=?", chunk.hash, chunk.size).toArray().length) throw new Error("missing chunk")
      }
    }
    this.sql.exec("INSERT INTO records VALUES(?,?,?,?)", record.id, record.metadata, JSON.stringify(record.contents), JSON.stringify(record.references))
  }
  private requireRecord(id: string) {
    if (!this.sql.exec("SELECT 1 FROM records WHERE id=?", id).toArray().length) throw new Error("missing content record")
  }
  async protect(name: string, ids: string[], { lifetime = "durable" }: { lifetime?: "handle" | "durable" } = {}) {
    for (const id of ids) this.requireRecord(id)
    if (ids.length) this.sql.exec("INSERT OR REPLACE INTO pins VALUES(?,?,?)", name, lifetime, JSON.stringify(ids))
    else this.sql.exec("DELETE FROM pins WHERE name=? AND lifetime=?", name, lifetime)
  }
  async listProtections() {
    return this.sql.exec<{name:string;lifetime:"handle"|"durable";ids:string}>("SELECT * FROM pins ORDER BY name,lifetime").toArray()
      .map(({name,lifetime,ids}) => ({name,lifetime,recordIds:JSON.parse(ids) as string[]}))
  }
  async usage() {
    const {chunks,bytes} = this.sql.exec<{chunks:number;bytes:number}>("SELECT COUNT(*) AS chunks,COALESCE(SUM(size),0) AS bytes FROM chunks").one()
    const {records,metadata} = this.sql.exec<{records:number;metadata:number}>("SELECT COUNT(*) AS records,COALESCE(SUM(length(metadata)+length(contents)+length(refs)),0) AS metadata FROM records").one()
    return { chunks, records, physicalBytes: bytes + metadata }
  }
  async collect(): Promise<never> { throw new Error("collection unsupported in retained-fixture comparison") }
  async close() {}
}
