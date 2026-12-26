import { createHash } from "node:crypto"
import { rejects } from "node:assert/strict"
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { verifyFixture, type Entry } from "../journal/authority"
import { openController } from "../journal/controller"

const file = "workspace-tools.sqlite"
const stop = "Dispatch disabled. Stop. Obtain a verified backup and independent receipts for the same run before reconciling."
const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex")

function requireMatch(actual: unknown, expected: unknown) {
  if (!isDeepStrictEqual(actual, expected)) throw new Error(stop)
}

function observe(root: string, marker: string, phase: "initial" | "later"): Entry[] {
  const child = Bun.spawnSync([process.execPath, "--no-env-file", "--no-install", join(import.meta.dir, "seed.ts"), phase], {
    cwd: root, env: { RESTORE_MARKER: marker }, stdout: "pipe", stderr: "pipe",
  })
  if (!child.success) throw new Error(stop)
  requireMatch(readdirSync(root).sort(), [file, "marker"].sort())
  const rows = child.stdout.toString().trim().split("\n").map(line => JSON.parse(line) as Entry)
  // Bind observed replies to the requested fixture operations before retaining them.
  const requested = phase === "initial" ? [1, 2] : [3]
  requireMatch(rows, requested.map(id => ({
    key: "op-" + id, intent: "reserve-" + id, receipt: "receipt-" + id, wake: "wake-" + id, state: "held",
  })))
  return rows
}

export function capture(later = true) {
  const source = mkdtempSync("/tmp/port-journal-")
  try {
    const run = crypto.randomUUID()
    writeFileSync(join(source, "marker"), run, { mode: 0o600, flag: "wx" })
    const acks = observe(source, run, "initial")
    const image = readFileSync(join(source, file))
    const manifest = { run, at: Date.now(), head: acks.length, sha256: digest(image) }
    // External resolution is synthetic. The journal itself only records holds.
    const resolved = later ? [{ key: "op-2", receipt: "receipt-2" }] : []
    if (later) acks.push(...observe(source, run, "later"))
    const evidence = { run, acks, resolved }
    // Keep this pin with the observer, separate from the image and evidence being checked.
    return { bundle: { image, manifest, evidence }, pin: digest(JSON.stringify([manifest, evidence])) }
  } finally {
    rmSync(source, { recursive: true, force: true })
  }
}

type Capture = ReturnType<typeof capture>["bundle"]

export function compare(rows: Entry[], { manifest, evidence }: Capture) {
  const { acks, resolved } = evidence
  requireMatch(manifest.run, evidence.run)
  requireMatch(new Set(acks.map(row => row.key)).size, acks.length)
  requireMatch(rows.length, manifest.head)
  requireMatch(rows, acks.slice(0, manifest.head))
  const pending = new Map(rows.map(row => [row.key, row.receipt]))
  for (const { key, receipt } of resolved) {
    requireMatch(pending.get(key), receipt)
    requireMatch(pending.delete(key), true)
  }
  return {
    unresolvedHeld: [...pending.keys()],
    resolvedSinceBackup: resolved.map(row => row.key),
    missingAcknowledged: acks.slice(manifest.head).map(row => row.key),
  }
}

async function inspect(root: string, input: Capture, stale?: string) {
  const reader = await openController(root)
  try {
    if (stale) await rejects(reader.events(stale), /Stale controller generation/)
    const rows = await reader.events(reader.generation)
    const report = compare(rows, input)
    for (const { key } of input.evidence.acks) {
      requireMatch(await reader.lookup(reader.generation, key), rows.find(row => row.key === key))
    }
    return { report, generation: reader.generation }
  } finally {
    await reader.close()
  }
}

export async function recover(input: Capture, expectedPin: string) {
  const start = performance.now()
  const { image, manifest, evidence } = input
  requireMatch(digest(JSON.stringify([manifest, evidence])), expectedPin)
  requireMatch(digest(image), manifest.sha256)
  const root = mkdtempSync("/tmp/port-journal-")
  try {
    verifyFixture(root)
    writeFileSync(join(root, "marker"), crypto.randomUUID(), { mode: 0o600, flag: "wx" })
    const path = join(root, file)
    writeFileSync(path, image, { mode: 0o600, flag: "wx" })
    requireMatch(digest(readFileSync(path)), manifest.sha256)
    const { report, generation } = await inspect(root, input)
    requireMatch((await inspect(root, input, generation)).report, report)
    requireMatch(readdirSync(root).sort(), ["marker", file])
    requireMatch(digest(readFileSync(path)), manifest.sha256)
    return {
      dispatchEnabled: false, staleReaderRefused: true, ...report,
      acknowledged: evidence.acks.length, restored: manifest.head,
      missingCount: report.missingAcknowledged.length, unresolvedCount: report.unresolvedHeld.length,
      resolvedCount: report.resolvedSinceBackup.length, backupAgeMs: Date.now() - manifest.at,
      recoveryMs: Number((performance.now() - start).toFixed(3)),
      next: "Keep holds. Compare original IDs with independent outcomes. Obtain a newer verified backup for missing receipts. Never resubmit.",
    }
  } catch {
    throw new Error(stop)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  if (process.argv.length !== 2) {
    console.error("This offline rehearsal accepts no arguments or paths. Dispatch disabled.")
    console.error("Usage: bun --no-env-file --no-install restore/restore.ts")
    process.exit(2)
  }
  console.error("Offline restore rehearsal. Dispatch disabled.")
  try {
    const { bundle, pin } = capture()
    const report = await recover(bundle, pin)
    console.log(JSON.stringify(report))
    console.error(report.next)
  } catch {
    console.error(stop)
    process.exitCode = 1
  }
}
