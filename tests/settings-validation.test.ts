import { expect, test } from "bun:test"
import {
  cancelInput, conversationPage, conversationResult, cutoverInput, needsProof, onboardingWrite, ownerEffect,
  settingsWrite, snapshotScope, validSecret, verifiedProof,
} from "../src/blood/api-settings-validation.js"
import { defaultSettings, MAX_PERMISSION_PATTERNS } from "../src/settings.js"

const expectedSnapshotID = "a".repeat(64)
const scope = { conversationID: " c ", sessionID: "s", reservationID: "r" }
const cutover = { conversationID: "c", cutoverID: "x", expectedSnapshotID, sessionID: "s", throughSeq: -0 }

test("collector pages retain literal backslashes, exact size and insertion order", () => {
  expect(conversationPage("")).toEqual({ prefix: "conversation:", limit: 10 })
  expect(conversationPage("\\:.-_")).toEqual({ prefix: "conversation:", limit: 10, startAfter: "conversation:\\:.-_" })
  expect(conversationPage("/")).toBeInstanceOf(Response)
  const rows = new Map(Array.from({ length: 10 }, (_, i) => [String(i), { key: `c${i}` }] as const))
  expect(conversationResult(rows).nextCursor).toBe("c9")
  rows.delete("9")
  expect(conversationResult(rows).nextCursor).toBeNull()
  expect(ownerEffect(false, true, false)).toBe("ack")
  expect(ownerEffect(true, true, false)).toBe("conflict")
})

test("recovery captures fields once before validation and keeps the request order", () => {
  const reads: string[] = []
  const input = new Proxy({ ...cutover, extra: true }, {
    get(target, key) { reads.push(String(key)); return Reflect.get(target, key) },
  })
  const result = cutoverInput(input)
  expect(reads).toEqual(Object.keys(cutover))
  expect(Object.keys(result)).toEqual(reads)
  expect(result).toEqual(cutover)
  expect(cancelInput({ ...scope, expectedSnapshotID })).toEqual({ conversationID: " c ", reservationID: "r", expectedSnapshotID })
  expect(snapshotScope(new URLSearchParams(scope))).toEqual([" c ", "s", "r"])
  expect(needsProof({ ok: false, error: "bad" })).toBe(false)
  expect(needsProof({ ok: true, value: {} })).toBe(true)
  expect(verifiedProof(false)).toBe(false)
})

test("IDs count UTF-16 units and preserve whitespace; recovery errors are exact", async () => {
  const id = "🐚".repeat(128)
  expect(cutoverInput({ ...cutover, sessionID: id })).not.toBeInstanceOf(Response)
  for (const sessionID of [id + "a", "\ufeff", null]) {
    expect(cutoverInput({ ...cutover, sessionID })).toBeInstanceOf(Response)
  }
  const bad = cancelInput([])
  if (!(bad instanceof Response)) throw new Error("array accepted")
  expect(bad.status).toBe(400)
  expect(await bad.json()).toEqual({ error: "cancellation request must be a JSON object" })
})

test("secret validation short circuits before reading a value", () => {
  const body = { key: "", get value(): never { throw new Error("unexpected value read") } }
  expect(validSecret("putSecret", body)).toBeFalsy()
  body.key = "k"
  expect(validSecret("deleteSecret", body)).toBeTruthy()
  expect(validSecret("putSecret", { key: "k", value: "" })).toBeTruthy()
})

test("only settings writes bump version; combined limits precede clock and storage", async () => {
  const current = defaultSettings({})
  current.onboarding = { githubConnectedAt: 1 }
  const next = onboardingWrite(current, { completedAt: 2 })
  expect(next.onboarding).toEqual({ githubConnectedAt: 1, completedAt: 2 })
  expect(next.version).toBe(current.version)
  current.permissions.ask = Array(MAX_PERMISSION_PATTERNS).fill("x")
  const saved = settingsWrite(current, current)
  if (saved instanceof Response) throw new Error("rejected at cap")
  expect(saved.version).toBe(current.version + 1)
  current.permissions.ask.push("y")
  const bad = settingsWrite(current, current)
  if (!(bad instanceof Response)) throw new Error("accepted over cap")
  expect(await bad.json()).toEqual({ error: `Combined rules exceed ${MAX_PERMISSION_PATTERNS} patterns per list` })
})
