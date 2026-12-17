import assert from "node:assert/strict"
import { createHash } from "node:crypto"

export const scenarios = ["complete", "failed", "overflow", "timeout", "cancel"] as const
export type Scenario = typeof scenarios[number]
export type Arm = "bun" | "go"
export const sha = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex")
export const capture = 65_536
export const limit = 1_048_576
export const stopGraceMs = 1500
const binary = (size: number) => Buffer.from(Uint8Array.from({ length: size }, (_, i) => i % 256))
const stdout = binary(capture + 1)
const stderr = binary(257)
export const revision = sha(Buffer.concat([stdout, stderr]))

export function request(scenario: Scenario, slot: number, pair: string) {
  assert.ok(scenarios.includes(scenario))
  assert.ok(slot === 0 || slot === 1)
  return {
    version: 1, operationID: sha(`runner-v1:${pair}:${slot}`), revision, generation: String(9007199254740993n + BigInt(slot)),
    scenario, timeoutMs: scenario === "timeout" ? 500 : 4000, capture, limit,
  }
}
export type Request = ReturnType<typeof request>
export function cancellation(item: Request) {
  return `${item.operationID}:${item.generation}`
}

export function validateBatch(batch: Request[]) {
  assert.ok(Array.isArray(batch) && (batch.length === 1 || batch.length === 2))
  batch.forEach((item, slot) => {
    assert.match(item.operationID, /^[a-f0-9]{64}$/)
    assert.deepEqual(item, { ...request(item.scenario, slot, "validation"), operationID: item.operationID })
  })
  assert.equal(new Set(batch.map(item => item.operationID)).size, batch.length)
}

export type Frame = { bytes: number; data: string }
export type Receipt = {
  request: Request
  outcome: Scenario
  exitCode: number | null
  stdout: Frame
  stderr: Frame
  elapsedNs: string
}

function checkFrame(frame: Frame, bytes: Buffer) {
  assert.equal(frame.bytes, bytes.length)
  assert.equal(frame.data.length, 4 * Math.ceil(Math.min(bytes.length, capture) / 3))
  assert.ok(frame.data === bytes.subarray(0, capture).toString("base64"), "binary mismatch")
}

export function checkReceipt(value: Receipt, expected: Request) {
  assert.deepEqual(Object.keys(value).sort(), ["elapsedNs", "exitCode", "outcome", "request", "stderr", "stdout"])
  assert.deepEqual(value.request, expected)
  assert.equal(value.outcome, expected.scenario)
  assert.equal(typeof value.elapsedNs, "string")
  assert.match(value.elapsedNs, /^[1-9]\d{0,18}$/)
  const completed = expected.scenario === "complete" || expected.scenario === "failed"
  assert.equal(value.exitCode, completed ? (expected.scenario === "complete" ? 0 : 7) : null)
  if (expected.scenario === "overflow") {
    assert.equal(value.stdout.bytes, limit + 1)
    assert.ok(value.stdout.data === stdout.subarray(0, capture).toString("base64"))
  } else checkFrame(value.stdout, completed ? stdout : Buffer.alloc(0))
  checkFrame(value.stderr, completed ? stderr : Buffer.alloc(0))
  if (expected.scenario === "timeout") {
    assert.ok(BigInt(value.elapsedNs) >= BigInt(expected.timeoutMs - 10) * 1_000_000n)
    assert.ok(BigInt(value.elapsedNs) <= BigInt(expected.timeoutMs + stopGraceMs) * 1_000_000n, "late timeout")
  }
  if (expected.scenario === "cancel") assert.ok(BigInt(value.elapsedNs) < BigInt(expected.timeoutMs) * 1_000_000n)
}
