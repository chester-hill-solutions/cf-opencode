import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { checkReceipt, request, sha, stopGraceMs, validateBatch, type Receipt } from "./contract"
import { env, gone } from "./controller"

test("wire refuses commands, stale versions, unsafe counters and changed resource policy", () => {
  const first = request("complete", 0, "pair")
  const second = request("complete", 1, "pair")
  validateBatch(JSON.parse(JSON.stringify([first, second])))
  for (const change of [
    { argv: ["other"] }, { version: 2 }, { revision: "other" }, { generation: "09007199254740993" },
    { generation: String(Number(first.generation)) }, { limit: first.limit + 1 }, { timeoutMs: 0 },
  ]) expect(() => validateBatch([{ ...first, ...change }])).toThrow()
  expect(() => validateBatch([first, { ...second, operationID: first.operationID }])).toThrow()
})

test("reject forged binary capture, receipt substitution and unsafe elapsed representation", () => {
  const expected = request("complete", 0, "pair")
  const data = Buffer.from(Array.from({ length: 65_536 }, (_, i) => i & 255))
  const valid: Receipt = {
    request: expected, outcome: "complete", elapsedNs: "1234567", exitCode: 0,
    stdout: { bytes: 65_537, data: data.toString("base64") },
    stderr: { bytes: 257, data: data.subarray(0, 257).toString("base64") },
  }
  checkReceipt(valid, expected)
  expect(() => checkReceipt(valid, request("complete", 0, "other"))).toThrow()
  expect(() => checkReceipt({ ...valid, elapsedNs: "1e9" }, expected)).toThrow()
  for (const payload of [data.fill(0).toString("base64"), "AA==", valid.stdout.data + "AAAA"]) {
    expect(() => checkReceipt({ ...valid, stdout: { ...valid.stdout, data: payload } }, expected)).toThrow()
  }
})

test("a restarted controller recovers a validated terminal observation and never relaunches", () => {
  const dir = mkdtempSync(join(tmpdir(), "runner-replay-"))
  const put = (file: string, value: unknown) => writeFileSync(join(dir, file), JSON.stringify(value))
  const open = () => Bun.spawnSync([process.execPath, "--no-env-file", "--no-install", join(import.meta.dir, "controller.ts"), "go"],
    { cwd: dir, env, timeout: 5000 })
  try {
    const batch = [request("cancel", 0, "claim")]
    put("batch.json", batch)
    put("claim", { arm: "go", batch })
    expect(JSON.parse(open().stdout.toString())).toEqual({ status: "unknown" })
    const terminal: Receipt = { request: batch[0], outcome: "cancel", exitCode: null,
      stdout: { bytes: 0, data: "" }, stderr: { bytes: 0, data: "" }, elapsedNs: "1" }
    put(`terminal-${batch[0].operationID}.json`, terminal)
    expect(JSON.parse(open().stdout.toString())).toEqual({ status: "recovered", digest: sha(JSON.stringify([terminal])), receipts: [terminal] })
    put(`terminal-${batch[0].operationID}.json`, { ...terminal, request: { ...batch[0], generation: "1" } })
    expect(open().stderr.toString()).toContain("AssertionError")
    put("claim", { arm: "bun", batch })
    expect(open().stderr.toString()).toContain("AssertionError")
    put("claim", { arm: "go", batch })
    writeFileSync(join(dir, "receipt"), "{")
    expect(open().stderr.toString()).toContain("SyntaxError")
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("a late timeout or delayed reply cannot restart the termination grace period", async () => {
  const item = request("timeout", 0, "late")
  const last = BigInt(item.timeoutMs + stopGraceMs) * 1_000_000n
  const empty = { bytes: 0, data: "" }
  const receipt: Receipt = { request: item, outcome: "timeout", exitCode: null, stdout: empty, stderr: empty, elapsedNs: String(last) }
  checkReceipt(receipt, item)
  expect(() => checkReceipt({ ...receipt, elapsedNs: String(last + 1n) }, item)).toThrow("late timeout")

  // By the time a delayed controller replies, even an empty PID set is too late.
  const expired = performance.now() - stopGraceMs - 1
  await expect(gone([], expired)).rejects.toThrow("termination observation exceeded grace")
  await expect(gone([process.pid], expired)).rejects.toThrow("termination observation exceeded grace")
})
