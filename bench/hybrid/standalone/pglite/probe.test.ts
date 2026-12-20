import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { matches, traceCounts } from "./checks"

const first = { receipt: "receipt-1", wake: "wake-1" }

test("the independent receipt oracle rejects lost, duplicated, torn and unacknowledged pairs", () => {
  expect(matches([first], [first])).toBe(true)
  expect(matches([first], [])).toBe(false)
  expect(matches([first], [first, first])).toBe(false)
  expect(matches([first], [{ ...first, wake: "wake-2" }])).toBe(false)
  expect(matches([first], [{ ...first, receipt: "receipt-2" }])).toBe(false)
  expect(matches([first], [{ ...first, wake: null }])).toBe(false)
  expect(matches([first], [{ ...first, receipt: null }])).toBe(false)
  expect(matches([], [first])).toBe(false)
})

test("trace attribution separates control, database and unrelated descriptors", () => {
  const trace = [
    '9 openat(AT_FDCWD, "/work/db/data", O_RDWR|O_DSYNC) = 5</work/db/data>',
    '9 open("/work/db2/data", O_RDWR|O_SYNC) = 6</work/db2/data>',
    "9 fdatasync(5</work/db/data>) = 0",
    "9 fsync(6</work/db2/data>) = 0",
    "9 fsync(7</work/control>) = 0",
    "9 fsync(8</work/control-other>) = 0",
  ].join("\n")
  expect(traceCounts(trace, "/work")).toMatchObject({ dbOpens: 1, dbSyncOpens: 1, dbSync: 1, controlSync: 1 })
  expect(traceCounts("9 fsync(7</work/control>) = -1 EIO (Input/output error)", "/work").controlSync).toBe(0)
})

// Exercise the package entry points in separate processes. A private PATH makes
// the unavailable-tracer case deterministic even on a fully equipped runner.
function run(command: "probe" | "qualify") {
  const dir = mkdtempSync(join(tmpdir(), "pglite-validation-"))
  try {
    symlinkSync(process.execPath, join(dir, "bun"))
    const result = Bun.spawnSync([process.execPath, "run", command], {
      cwd: import.meta.dir,
      env: { ...process.env, TMPDIR: dir, PATH: command === "qualify" ? dir : process.env.PATH },
      stdout: "pipe",
      stderr: "pipe",
    })
    const stdout = result.stdout.toString()
    const stderr = result.stderr.toString()
    expect(stdout + stderr).not.toContain(dir)
    expect(stdout + stderr).not.toContain("/tmp/port-pglite-")
    const report = JSON.parse(stdout)
    expect(report).toMatchObject({ version: 1, eligible: false, host: { platform: "linux", arch: process.arch, bun: Bun.version } })
    expect(stderr).toContain(report.verdict)
    expect(report.verdict).toContain("Durability unproven")
    const firstCase = stderr.indexOf("PASS default/before-commit")
    expect(firstCase).toBeGreaterThan(0)
    const notice = stderr.slice(0, firstCase)
    expect(notice).toContain("Process-only diagnostic")
    expect(notice).toContain("guest resets lost acknowledged receipts and wakes on PGlite NodeFS even with fsync on")
    expect(notice).toContain("plain SQLite DELETE/FULL")
    expect(notice).toContain("vm/README.md")
    expect(notice).toContain("capped Linux tmpfs")
    expect(notice).toContain("volume/README.md")
    expect(result.exitCode).toBe(command === "probe" ? 0 : 1)
    const cases = Object.fromEntries(report.cases.map((item: { id: string }) => [item.id, item]))
    expect(Object.keys(cases)).toHaveLength(report.cases.length)
    for (const item of report.cases) {
      expect(["PASS", "BLOCKED"]).toContain(item.status)
      expect(item.detail.length).toBeGreaterThan(0)
      expect(item.next.length).toBeGreaterThan(0)
    }
    for (const id of ["disk-full", "power-loss", "persistence"]) expect(cases[id].status).toBe("BLOCKED")
    return cases
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test.skipIf(process.platform !== "linux")("real NodeFS restarts preserve exact commit boundaries and caller knowledge in both startup modes", () => {
  const cases = run("probe")
  for (const mode of ["default", "fsync-on"]) {
    for (const [point, acknowledged, observed, callerOutcome] of [
      ["before-commit", [], [], "not-committed"],
      ["after-commit-before-ack", [], [first], "unknown"],
      ["after-ack", [first], [first], "acknowledged"],
      ["next-open", [first], [first], "acknowledged"],
    ] as const) {
      expect(cases[`${mode}/${point}`]).toMatchObject({
        status: "PASS",
        evidence: {
          signal: "SIGKILL", acknowledged, observed,
          callerOutcome,
        },
      })
    }
    const sync = cases[`${mode}/sync`]
    if (sync.status === "PASS") {
      expect(sync.evidence.fsync).toBe(mode === "default" ? "off" : "on")
      expect(sync.evidence.synchronous_commit).toBe("on")
      expect(sync.evidence.controlSync).toBeGreaterThan(0)
      expect(sync.evidence.dbOpens).toBeGreaterThan(0)
    }
  }
  expect(cases["corrupt-directory"].status).toBe("PASS")
  expect(cases["injected-enospc"]).toMatchObject({
    status: "PASS",
    evidence: { injected: true, rejected: true, timedOut: false, acknowledged: [first], observed: [first] },
  })
  const wal = cases["injected-wal-enospc"]
  expect(wal.evidence).toMatchObject({ injected: true, acknowledged: [first], observed: [first] })
  if (wal.evidence.timedOut) {
    expect(wal.status).toBe("BLOCKED")
    expect(wal.evidence).toMatchObject({ rejected: false, signal: "SIGKILL" })
  } else {
    expect(wal.status).toBe("PASS")
    expect(wal.evidence.rejected).toBe(true)
  }
}, 180_000)

test.skipIf(process.platform !== "linux")("qualification refuses promotion when strace is missing", () => {
  const cases = run("qualify")
  for (const mode of ["default", "fsync-on"]) expect(cases[`${mode}/sync`].status).toBe("BLOCKED")
}, 180_000)
