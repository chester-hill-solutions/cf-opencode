import { Database } from "bun:sqlite"
import { deepStrictEqual } from "node:assert"
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { release } from "node:os"
import { openAuthority, provision, type Entry } from "./authority"
import { openProjection, readProjection, rebuild } from "./projection"

if (process.argv.length > 3 || (process.argv[2] && process.argv[2] !== "--directory-sync")) {
  throw new Error("Expected no arguments or --directory-sync")
}
const options = { directorySync: process.argv[2] === "--directory-sync" }

const requests: Entry[] = Array.from({ length: 10 }, (_, i) => ({
  key: "op-" + (i + 1), intent: "reserve-" + (i + 1), receipt: "receipt-" + (i + 1),
  wake: "wake-" + (i + 1), state: "held",
}))

const ms = (duration: number) => Number(duration.toFixed(3))

async function acknowledge(root: string) {
  const start = performance.now()
  await provision(root, options)
  const source = await openAuthority(root, options)
  const initializeMs = ms(performance.now() - start)
  try {
    const samples = []
    for (const expected of requests) {
      const before = performance.now()
      const reply = await source.reserve(expected.key, expected.intent)
      samples.push(performance.now() - before)
      deepStrictEqual(reply, expected)
    }
    const sorted = [...samples].sort((a, b) => a - b)
    return {
      initializeMs, samplesMs: samples.map(ms), medianMs: ms((sorted[4] + sorted[5]) / 2),
      totalMs: ms(samples.reduce((a, b) => a + b, 0)),
    }
  } finally {
    await source.close()
  }
}

async function recover(root: string) {
  const start = performance.now()
  const source = await openAuthority(root, options)
  try {
    const first = await source.lookup(requests[0].key)
    const reopenThroughLookupMs = ms(performance.now() - start)
    deepStrictEqual(first, requests[0])
    const entries = await source.events()
    deepStrictEqual(entries, requests)
    const reopenThroughValidationMs = ms(performance.now() - start)

    const before = performance.now()
    const db = await openProjection(root)
    const opened = performance.now()
    try {
      await rebuild(db, entries)
      deepStrictEqual(await readProjection(db), requests)
      const verified = performance.now()
      return {
        reopenThroughLookupMs, reopenThroughValidationMs, verifiedRows: entries.length,
        projection: {
          freshOpenMs: ms(opened - before), replayAndVerifyMs: ms(verified - opened), totalMs: ms(verified - before),
        },
      }
    } finally {
      await db.close()
    }
  } finally {
    await source.close()
  }
}

function describe(root: string) {
  const file = root + "/workspace-tools.sqlite"
  const mounts = readFileSync("/proc/self/mountinfo", "utf8").split("\n").map(line => line.split(" "))
  const mount = mounts.find(row => row[4] === "/tmp") ?? mounts.find(row => row[4] === "/")
  if (!mount) throw new Error("Missing filesystem information")
  const db = new Database(file, { readonly: true })
  try {
    const version = db.query<{ version: string }, []>("SELECT sqlite_version() AS version").get()
    const mode = db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()
    if (!version || mode?.journal_mode !== "delete") throw new Error("Unexpected SQLite environment")
    const projectionBytes = readdirSync(root + "/projection", { recursive: true, withFileTypes: true })
      .filter(item => item.isFile())
      .reduce((sum, item) => sum + statSync(item.parentPath + "/" + item.name).size, 0)
    return {
      platform: process.platform, arch: process.arch, kernel: release(), filesystem: mount[mount.indexOf("-") + 1],
      bun: Bun.version, sqlite: version.version, journalMode: mode.journal_mode, sourceBytes: statSync(file).size, projectionBytes,
    }
  } finally {
    db.close()
  }
}

const root = mkdtempSync("/tmp/port-journal-")
try {
  const { version } = await Bun.file(import.meta.dir + "/../node_modules/@electric-sql/pglite/package.json").json()
  if (process.platform !== "linux" || Bun.version !== "1.4.5" || version !== "0.6.3") throw new Error("Unsupported host")
  const acknowledgement = await acknowledge(root)
  const recovery = await recover(root)
  console.log(JSON.stringify({
    eligible: false, directorySync: options.directorySync, host: { ...describe(root), pglite: version },
    writers: 1, operations: requests.length, acknowledgement, recovery,
    limits: "One local sample. Source acknowledgements exclude setup and projection. No power-loss or settlement proof.",
  }, null, 2))
} finally {
  rmSync(root, { recursive: true, force: true })
}
