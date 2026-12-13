import { expect, test } from "bun:test"
import { capture, compare, recover } from "./restore"

const blocked = /Dispatch disabled.*verified backup and independent receipts/

test("restore reports lost ACKs and changed outcomes separately without writing back", async () => {
  const { bundle, pin } = capture()
  const original = Buffer.from(bundle.image)
  const report = await recover(bundle, pin)
  expect(report).toMatchObject({
    dispatchEnabled: false, staleReaderRefused: true, acknowledged: 3, restored: 2,
    unresolvedHeld: ["op-1"], resolvedSinceBackup: ["op-2"], missingAcknowledged: ["op-3"],
    missingCount: 1, unresolvedCount: 1, resolvedCount: 1,
  })
  expect(report.backupAgeMs).toBeGreaterThanOrEqual(0)
  expect(report.recoveryMs).toBeGreaterThan(0)
  expect(bundle.image.equals(original)).toBe(true)
})

test("even a matching backup grants no permission to dispatch", async () => {
  const { bundle, pin } = capture(false)
  expect(await recover(bundle, pin)).toMatchObject({
    dispatchEnabled: false, unresolvedHeld: ["op-1", "op-2"], missingCount: 0, resolvedCount: 0,
  })
})

test("reject damaged images, different generations and tampered independent evidence", async () => {
  const { bundle, pin } = capture()
  const { bundle: stale } = capture(false)
  await expect(recover(stale, pin)).rejects.toThrow(blocked)
  await expect(recover({ ...bundle, image: bundle.image.subarray(0, 512) }, pin)).rejects.toThrow(blocked)
  await expect(recover({ ...bundle, manifest: stale.manifest }, pin)).rejects.toThrow(blocked)
  const { evidence } = bundle
  for (const bad of [
    { ...evidence, resolved: [] },
    { ...evidence, acks: evidence.acks.slice(0, 2) },
    { ...evidence, acks: evidence.acks.concat(evidence.acks) },
    { ...evidence, acks: evidence.acks.map(row => ({ ...row, intent: "different" })) },
  ]) {
    await expect(recover({ ...bundle, evidence: bad }, pin)).rejects.toThrow(blocked)
  }
})

test("full comparison refuses extra, missing, reordered or inconsistent records and resolution conflicts", () => {
  const { bundle } = capture()
  const { acks, resolved } = bundle.evidence
  const rows = acks.slice(0, 2)
  for (const invalid of [acks, rows.slice(1), [...rows].reverse()]) {
    expect(() => compare(invalid, bundle)).toThrow(blocked)
  }
  for (const field of ["key", "intent", "receipt", "wake", "state"]) {
    expect(() => compare(rows.map(row => ({ ...row, [field]: "other" })), bundle)).toThrow(blocked)
  }
  for (const bad of [resolved.concat(resolved), [{ key: "op-1", receipt: "receipt-2" }]]) {
    bundle.evidence.resolved = bad
    expect(() => compare(rows, bundle)).toThrow(blocked)
  }
})

test("the offline command separates JSON from guidance and refuses caller targets", () => {
  const run = (...args: string[]) => Bun.spawnSync([
    process.execPath, "--no-env-file", "--no-install", import.meta.dir + "/restore.ts", ...args,
  ])
  const result = run()
  expect(result.success).toBe(true)
  expect(JSON.parse(result.stdout.toString())).toMatchObject({ dispatchEnabled: false, missingAcknowledged: ["op-3"] })
  expect(result.stderr.toString()).toMatch(/^Offline restore rehearsal\. Dispatch disabled\./)
  expect(result.stderr.toString()).toContain("Never resubmit")
  const refused = run("--target", "unsupported")
  expect(refused.exitCode).toBe(2)
  expect(refused.stdout.length).toBe(0)
  expect(refused.stderr.toString()).toBe(
    "This offline rehearsal accepts no arguments or paths. Dispatch disabled.\n" +
    "Usage: bun --no-env-file --no-install restore/restore.ts\n",
  )
})
