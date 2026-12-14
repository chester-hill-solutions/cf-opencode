import { expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { prepare, restoreSealed, trials, type Delivery, type Trial } from "./envelope"
import { receive } from "./receiver"
import { failureAdvice, publicReport } from "./sealed"

async function fixture(parts: Delivery, check: (dir: string) => Promise<void>) {
  const dir = mkdtempSync("/tmp/port-sealed-test-")
  try {
    for (const [part, data] of Object.entries(parts)) {
      if (data) writeFileSync(join(dir, part), data, { flag: "wx", mode: 0o600 })
    }
    await check(dir)
  } finally {
    parts.key?.fill(0)
    rmSync(dir, { recursive: true, force: true })
  }
}

for (const name of Object.keys(trials) as Trial[]) {
  test("receiver keeps dispatch off for " + name, async () => {
    const parts = await prepare(name)
    await fixture(parts, async dir => {
      const report = await receive(dir)
      expect(report.dispatchEnabled).toBe(false)
      expect(report.outcome).toBe(trials[name])
      expect(report.next.length).toBeGreaterThan(0)
      if (name === "stale") {
        expect(report).toMatchObject({
          acknowledged: 3, restored: 2, staleReaderRefused: true,
          unresolvedHeld: ["op-1"], resolvedSinceBackup: ["op-2"], missingAcknowledged: ["op-3"],
        })
      } else if (name === "complete") {
        expect(report).toMatchObject({
          acknowledged: 2, restored: 2, staleReaderRefused: true,
          unresolvedHeld: ["op-1", "op-2"], resolvedSinceBackup: [], missingAcknowledged: [],
        })
      } else {
        expect(report).not.toHaveProperty("restored")
      }
      const safe = publicReport(name, report)
      if (name === "stale" || name === "complete") {
        expect(safe).toMatchObject({ recoveryMs: expect.any(Number), backupAgeMs: expect.any(Number) })
      } else {
        expect(safe).not.toHaveProperty("recoveryMs")
        expect(safe).not.toHaveProperty("backupAgeMs")
      }
      const output = JSON.stringify(safe)
      expect(output.includes(dir)).toBe(false)
      if (parts.key) expect(output.includes(parts.key.toString("base64"))).toBe(false)
    })
  })
}

test("each backup has an independent key and reference bound to the entire ciphertext and observed run", async () => {
  const a = await prepare("complete")
  const b = await prepare("complete")
  try {
    if (!a.key || !b.key) throw new Error("Missing generated key")
    expect(a.key.equals(b.key)).toBe(false)
    expect(a.archive.equals(b.archive)).toBe(false)
    expect(a.archive.includes("SQLite format 3")).toBe(false)
    expect(a.archive.includes("receipt-1")).toBe(false)
    expect((await restoreSealed({ ...a, key: b.key })).outcome).toBe("key")
    expect((await restoreSealed({ ...a, archive: b.archive })).outcome).toBe("backup")
    const original = JSON.parse(a.reference.toString())
    for (const mutation of [{ version: 2 }, { run: "other" }, { bytes: 0 }, { sha256: "bad" }, { pin: "bad" }]) {
      const reference = Buffer.from(JSON.stringify({ ...original, ...mutation }))
      const report = await restoreSealed({ ...a, reference })
      expect(["backup", "evidence"]).toContain(report.outcome)
      expect(report.dispatchEnabled).toBe(false)
    }
  } finally {
    a.key?.fill(0)
    b.key?.fill(0)
  }
})

test("the receiver rejects nonprivate, aliased, malformed and oversized inputs without disclosing paths", async () => {
  await fixture(await prepare("complete"), async dir => {
    const key = join(dir, "key")
    chmodSync(key, 0o644)
    expect((await receive(dir)).outcome).toBe("invalid")
    chmodSync(key, 0o600)
    writeFileSync(key, Buffer.alloc(31))
    expect((await receive(dir)).outcome).toBe("key")
    unlinkSync(key)
    symlinkSync("reference", key)
    expect((await receive(dir)).outcome).toBe("invalid")
    unlinkSync(key)
    writeFileSync(key, Buffer.alloc(32), { mode: 0o600 })
    writeFileSync(join(dir, "archive"), Buffer.alloc(256 * 1024 + 1))
    expect((await receive(dir)).outcome).toBe("invalid")
    writeFileSync(join(dir, "archive"), Buffer.alloc(32))
    writeFileSync(join(dir, "reference"), "malformed " + dir)
    const report = await receive(dir)
    expect(report.outcome).toBe("invalid")
    expect(JSON.stringify(report).includes(dir)).toBe(false)
  })
})

test("sealed CLI refuses supplied paths before starting Docker", () => {
  const run = Bun.spawnSync([process.execPath, "--no-env-file", "--no-install", import.meta.dir + "/sealed.ts", "--key", "not-accepted"])
  expect(run.exitCode).toBe(2)
  expect(run.stdout.length).toBe(0)
  expect(run.stderr.toString()).toContain("Dispatch disabled")
  expect(run.stderr.toString()).not.toContain("not-accepted")
})

test("only verified numeric timings can enter the public report", async () => {
  await fixture(await prepare("stale"), async dir => {
    const report = await receive(dir)
    for (const field of ["recoveryMs", "backupAgeMs"]) {
      for (const value of [undefined, -1, NaN, Infinity, Number.MAX_VALUE, "42", {}, null]) {
        expect(() => publicReport("stale", { ...report, [field]: value })).toThrow("Invalid recovery timing")
      }
    }
    const safe = publicReport("stale", { ...report, privatePath: dir })
    expect(JSON.stringify(safe).includes(dir)).toBe(false)
    expect(() => publicReport("stale", { ...report, dispatchEnabled: true })).toThrow("Unexpected result")
  })
})

test("recovery mismatches and setup failures get distinct safe next steps", () => {
  const advice = (check: () => unknown) => {
    try {
      check()
    } catch (error) {
      return failureAdvice(error)
    }
    throw new Error("Expected failure")
  }
  const setup = failureAdvice(new Error("/private/marker"))
  const mismatch = advice(() => publicReport("complete", { outcome: "invalid", dispatchEnabled: false }))
  expect(setup).toContain("cached image")
  expect(setup).not.toContain("/private/marker")
  expect(mismatch).toContain("Keep the target offline")
  expect(mismatch).not.toContain("Docker")
})
