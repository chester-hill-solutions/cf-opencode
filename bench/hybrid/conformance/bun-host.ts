import { Database } from "bun:sqlite"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openStandaloneWorkspaceLedger, provisionStandaloneWorkspaceLedger } from "../../../scripts/standalone-workspace-ledger"
import { challenge, marker, type Run } from "./contract"
import { exercise, type Fixture, type Intent } from "./scenario"

// Fixture only. The standalone plugin ledger is real; this second database
// supplies the conditional object interface without requiring an S3 service.
function objects(db: () => Database): Fixture["objects"] {
  return {
    async get(key) {
      const row = db().query<{ data: Uint8Array; etag: string }, [string]>("SELECT data, etag FROM objects WHERE key=?").get(key)
      if (!row) throw Object.assign(new Error("Missing object"), { status: 404 })
      return row
    },
    async put(key, value, { ifMatch, ifNoneMatch }) {
      const etag = crypto.randomUUID()
      if (!ifMatch && ifNoneMatch !== "*") throw Error("Missing object precondition")
      const result = ifMatch
        ? db().query("UPDATE objects SET data=?, etag=? WHERE key=? AND etag=?").run(value, etag, key, ifMatch)
        : db().query("INSERT OR IGNORE INTO objects VALUES (?, ?, ?)").run(key, value, etag)
      if (!result.changes) throw Object.assign(new Error("Object precondition failed"), { status: 412 })
    },
  }
}

async function run(directory: string, nonce: Run) {
  await provisionStandaloneWorkspaceLedger(directory)
  let ledger = await openStandaloneWorkspaceLedger(directory)
  const path = join(directory, "objects.sqlite")
  let db = new Database(path, { create: true })
  try {
    db.exec("CREATE TABLE objects(key TEXT PRIMARY KEY, data BLOB NOT NULL, etag TEXT NOT NULL)")
    return await exercise({
      host: "bun", objects: objects(() => db),
      get ledger() { return ledger.ledger },
      async restart() {
        await ledger.close()
        db.close()
        ledger = await openStandaloneWorkspaceLedger(directory)
        db = new Database(path, { create: false, readwrite: true })
      },
      receipts: () => ledger.transaction(async tx => [...(await tx.list<Intent>({ prefix: "workspace-tool:v1:" })).values()]),
    }, nonce)
  } finally {
    await ledger.close()
    db.close()
  }
}

const nonce = process.env.CONFORMANCE_RUN
if (!nonce || !process.versions.bun) throw Error("Run the paired conformance command with Bun")
const directory = await mkdtemp(join(tmpdir(), "edit-corpus-"))
try {
  console.log(marker + JSON.stringify(await run(directory, challenge(nonce))))
} finally {
  await rm(directory, { recursive: true, force: true })
}
