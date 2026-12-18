// Read-only synthetic diagnostic for #456. Temp directories only.
// It records the local commit boundary and does not grant storage authority.
import { Database } from "bun:sqlite"
import fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { release } from "node:os"
import { pathToFileURL } from "node:url"

const pgliteRoot = join(import.meta.dir, "..", "standalone", "pglite")
const pgliteEntry = join(pgliteRoot, "node_modules", "@electric-sql", "pglite", "dist", "index.js")
if (!fs.existsSync(pgliteEntry)) {
  process.stdout.write(JSON.stringify({ eligible: false, status: "BLOCKED", detail: "Install bench/hybrid/standalone/pglite with its frozen lockfile first." }) + "\n")
  process.exit(1)
}

const original = {
  openSync: fs.openSync.bind(fs),
  closeSync: fs.closeSync.bind(fs),
  writeSync: fs.writeSync.bind(fs),
  fsyncSync: fs.fsyncSync.bind(fs),
  fdatasyncSync: typeof fs.fdatasyncSync === "function" ? fs.fdatasyncSync.bind(fs) : undefined,
}
let active = false
let events = []
const paths = new Map()
function record(op, fd) {
  if (active) events.push({ op, path: paths.get(fd) ?? String(fd) })
}
fs.openSync = function (path, flags, mode) {
  const fd = original.openSync(path, flags, mode)
  paths.set(fd, String(path))
  record("open", fd)
  return fd
}
fs.closeSync = function (fd) {
  record("close", fd)
  paths.delete(fd)
  return original.closeSync(fd)
}
fs.writeSync = function (fd, ...args) {
  record("write", fd)
  return Reflect.apply(original.writeSync, undefined, [fd, ...args])
}
fs.fsyncSync = function (fd) {
  record("fsync", fd)
  return original.fsyncSync(fd)
}
if (original.fdatasyncSync) {
  fs.fdatasyncSync = function (fd) {
    record("fdatasync", fd)
    return original.fdatasyncSync(fd)
  }
}

async function phase(run) {
  events = []
  active = true
  try {
    await run()
    return events.slice()
  } finally {
    active = false
  }
}

function syncs(list) {
  return list.filter(event => event.op === "fsync" || event.op === "fdatasync")
}

const { PGlite } = await import(pathToFileURL(pgliteEntry).href)
const pgliteRecords = []
for (const mode of ["default", "fsync-on"]) {
  const root = fs.mkdtempSync(join(tmpdir(), "port456-pg-boundary-"))
  try {
    const db = await PGlite.create(join(root, "db"), {
      relaxedDurability: false,
      ...(mode === "fsync-on" ? { startParams: PGlite.defaultStartParams.filter(x => x !== "-F") } : {}),
    })
    const settings = (await db.query("SELECT current_setting('server_version') AS postgres, current_setting('fsync') AS fsync, current_setting('full_page_writes') AS full_page_writes, current_setting('synchronous_commit') AS synchronous_commit")).rows[0]
    const stream = db.Module.NODEFS.stream_ops
    const nodefsHasFsync = typeof stream.fsync
    const nodefsStreamOps = Object.keys(stream)
    const defaultParamsHasF = PGlite.defaultStartParams.includes("-F")
    await db.exec("CREATE TABLE receipts(id text PRIMARY KEY); CREATE TABLE wakes(id text PRIMARY KEY)")
    const commit = await phase(() => db.exec("BEGIN; INSERT INTO receipts VALUES('receipt-1'); INSERT INTO wakes VALUES('wake-1'); COMMIT;"))
    const checkpoint = await phase(() => db.exec("CHECKPOINT"))
    const close = await phase(() => db.close())
    const control = await phase(() => {
      const fd = fs.openSync(join(root, "control"), "wx")
      fs.writeSync(fd, "ok")
      fs.fsyncSync(fd)
      fs.closeSync(fd)
    })
    pgliteRecords.push({
      mode, settings, defaultParamsHasF, nodefsHasFsync, nodefsStreamOps,
      commitOps: commit.length, commitSyncs: syncs(commit),
      checkpointSyncs: syncs(checkpoint), closeSyncs: syncs(close),
      controlFsyncs: syncs(control),
    })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

const sqliteProfiles = [
  { name: "delete-full", journal: "DELETE", sync: "FULL", directorySync: false },
  { name: "delete-extra", journal: "DELETE", sync: "EXTRA", directorySync: false },
  { name: "delete-full-dir", journal: "DELETE", sync: "FULL", directorySync: true },
  { name: "wal-full", journal: "WAL", sync: "FULL", directorySync: false },
  { name: "wal-extra", journal: "WAL", sync: "EXTRA", directorySync: false },
  { name: "wal-full-dir", journal: "WAL", sync: "FULL", directorySync: true },
]
const sqliteRecords = []
for (const profile of sqliteProfiles) {
  const root = fs.mkdtempSync(join(tmpdir(), "port456-sqlite-boundary-"))
  try {
    const path = join(root, "ledger.db")
    let db = new Database(path, { create: true, readwrite: true })
    db.exec(`PRAGMA journal_mode=${profile.journal}; PRAGMA synchronous=${profile.sync}; CREATE TABLE kv(key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)`)
    db.close()
    db = new Database(path, { create: false, readwrite: true })
    db.exec(`PRAGMA synchronous=${profile.sync};`)
    const journalMode = db.query("PRAGMA journal_mode").get().journal_mode
    const synchronous = db.query("PRAGMA synchronous").get().synchronous
    db.exec("BEGIN IMMEDIATE; INSERT INTO kv VALUES('receipt-1','wake-1'); INSERT INTO kv VALUES('wake-1','receipt-1'); COMMIT;")
    if (profile.directorySync) {
      const fd = original.openSync(root, "r")
      try { original.fsyncSync(fd) } finally { original.closeSync(fd) }
    }
    const filesAtAck = fs.readdirSync(root).sort()
    db.close()
    const reader = new Database(path, { readonly: true })
    const rows = reader.query("SELECT key, value FROM kv ORDER BY key").all()
    reader.close()
    sqliteRecords.push({
      profile: profile.name, journalMode, synchronous,
      directorySyncAfterCommit: profile.directorySync, filesAtAck, rowsOnCleanReopen: rows,
    })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

const memory = new Database(":memory:")
const sqliteVersion = memory.query("SELECT sqlite_version() AS version").get().version
memory.close()
const pgliteVersion = JSON.parse(fs.readFileSync(join(pgliteRoot, "node_modules", "@electric-sql", "pglite", "package.json"), "utf8")).version
process.stdout.write(JSON.stringify({
  eligible: false,
  verdict: "Boundary diagnostic only. Guest resets lost acknowledged pairs on PGlite NodeFS and SQLite DELETE/FULL; keep current authority.",
  host: { platform: process.platform, arch: process.arch, kernel: release(), bun: Bun.version, sqlite: sqliteVersion, pglite: pgliteVersion, filesystem: "temp dir" },
  pglite: pgliteRecords,
  sqlite: { note: "Node fs calls do not intercept Bun's native SQLite; use Linux strace/VM evidence for SQLite fsync ordering.", profiles: sqliteRecords },
}, null, 2) + "\n")
