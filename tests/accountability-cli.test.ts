import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { bundleDigest } from "../src/accountability/canonical"
import { exportAccountabilityBundle } from "../src/accountability/export"
import { ACCOUNTABILITY_MAX_BUNDLE_BYTES } from "../src/accountability/schema"
import type { VerificationResult } from "../src/accountability/verify"
import { accountabilityFixture, ACCOUNTABILITY_AGENT, ACCOUNTABILITY_CONVERSATION_KEY } from "./accountability-fixture"

const script = join(import.meta.dir, "../scripts/verify-accountability.ts")
const fileLimit = ACCOUNTABILITY_MAX_BUNDLE_BYTES + 65_536
const filename = "CANARY_INPUT.json"
let directory: string

beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "accountability-cli-")) })
afterEach(async () => { await rm(directory, { recursive: true, force: true }) })

async function verifyFile(exit: 0 | 1, path = filename, ...flags: string[]): Promise<VerificationResult> {
  const child = Bun.spawn([process.execPath, "--no-env-file", script, path, ...flags], {
    cwd: directory, env: {}, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  })
  const [status, out, err] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ])
  expect(status).toBe(exit)
  expect(err).toBe("")
  expect(out).not.toContain(directory)
  expect(out).not.toContain("CANARY_")
  const result: VerificationResult = JSON.parse(out)
  expect(out).toBe(JSON.stringify(result) + "\n")
  expect(result.ok).toBe(exit === 0)
  return result
}

async function expectUnreadable(path: string) {
  expect(await verifyFile(1, path)).toEqual({
    ok: false, errors: [{ code: "invalid_input", message: expect.stringMatching(/^Bundle file is unreadable or arguments are invalid\./) }],
  })
}

test("CLI accepts a regular file and refuses missing, empty, non-UTF-8, directory and symlink inputs", async () => {
  const path = join(directory, filename)
  await expectUnreadable(filename)
  await writeFile(path, "")
  await expectUnreadable(filename)
  await writeFile(path, Uint8Array.of(0xff))
  await expectUnreadable(filename)
  await expectUnreadable(directory)
  await writeFile(path, JSON.stringify(await exportAccountabilityBundle(accountabilityFixture())))
  await verifyFile(0)
  const link = join(directory, "CANARY_LINK.json")
  await symlink(path, link)
  await expectUnreadable(link)
}, 15000)

test("CLI accepts formatting up to the file limit and refuses one extra byte", async () => {
  const json = JSON.stringify(await exportAccountabilityBundle(accountabilityFixture()))
  const padded = json + " ".repeat(fileLimit - Buffer.byteLength(json))
  const path = join(directory, filename)
  await writeFile(path, padded)
  await verifyFile(0)
  await writeFile(path, padded + " ")
  await expectUnreadable(filename)
})

test("CLI rejects a conflicting operator receipt without printing private identifiers", async () => {
  const input = accountabilityFixture()
  input.scope.contentMode = "metadata"
  const receipt = input.settings.reconciliations?.[0]
  if (!receipt) throw new Error("Missing operator reconciliation fixture")
  const { conversationID, reservationID, receiptID } = receipt
  input.settings.hold = null
  delete input.conversation.state.budgetReservation
  for (const operatorReceiptID of [receiptID, "CANARY_CONFLICTING_RECEIPT"]) {
    input.settings.retirements = [{
      conversationID, reservationID, operatorReceiptID, date: receipt.originDate,
      reason: "released", released: true, retiredAt: receipt.createdAt,
    }]
    const envelope = await exportAccountabilityBundle(input)
    await writeFile(join(directory, filename), JSON.stringify(envelope))
    const result = await verifyFile(operatorReceiptID === receiptID ? 0 : 1, filename, "--sha256", await bundleDigest(envelope))
    if (result.ok) continue
    expect(result.errors.map(error => error.code)).toEqual(["operator_receipt_mismatch"])
    for (const id of [conversationID, reservationID, receiptID]) expect(JSON.stringify(result)).not.toContain(id)
  }
})

test("CLI reports the canonical bundle limit separately from the input file limit", async () => {
  const envelope = await exportAccountabilityBundle(accountabilityFixture())
  const review = envelope.records.find(record => record.kind === "evidence.review")
  const check = review?.payload.checks[0]
  if (!review || !check) throw new Error("Missing fixture review check")
  // The arguments alone occupy 2 MiB, leaving room for the envelope inside the file allowance.
  const argv = Array.from({ length: 64 }, () => "x".repeat(2048))
  argv[0] = "CANARY_CONTENT".padEnd(2048, "x")
  review.payload.checks = Array.from({ length: 16 }, () => ({ ...check, argv }))
  const json = JSON.stringify(envelope)
  expect(Buffer.byteLength(json)).toBeGreaterThan(ACCOUNTABILITY_MAX_BUNDLE_BYTES)
  expect(Buffer.byteLength(json)).toBeLessThanOrEqual(fileLimit)
  await writeFile(join(directory, filename), json)
  const result = await verifyFile(1)
  if (result.ok) throw new Error("Expected a bundle size refusal")
  expect(result.errors).toContainEqual({ code: "bounds_exceeded", message: "Canonical bundle exceeds the size limit" })
})

test("CLI verifies both partial and complete exports and reports the missing collection", async () => {
  const input = accountabilityFixture()
  for (const complete of [false, true]) {
    if (complete) input.conversation.checks = []
    else delete input.conversation.checks
    const { bundle, records } = await exportAccountabilityBundle(input)
    await writeFile(join(directory, filename), JSON.stringify({ bundle, records }))
    const result = await verifyFile(0, filename, "--agent", ACCOUNTABILITY_AGENT, "--conversation-key", ACCOUNTABILITY_CONVERSATION_KEY)
    if (!result.ok) throw new Error("Expected a verified bundle")
    expect(result.manifest).toEqual({
      schemaVersion: 1, exportID: bundle.exportID, generatedAt: bundle.generatedAt, filters: bundle.filters,
      complete, recordCount: records.length, sourceCount: bundle.sources.length, unknowns: bundle.unknowns,
      gaps: complete ? [] : [{
        source: "conversation", kind: "not_recorded", reasonCode: "conversation_checks_not_read", from: null, to: null,
      }],
    })
  }
})
