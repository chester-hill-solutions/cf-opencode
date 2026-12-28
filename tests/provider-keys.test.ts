import { expect, test } from "bun:test"
import { z } from "zod"
import type { ProviderSnapshot } from "../src/blood/api-provider-keys"
import { backend } from "../src/blood/backend"

test("provider modes distinguish brokered agents from directly usable models", () => {
  expect(backend.providerKeyModes("brokered-both")).toEqual({ model: true, agent: true, brokered: true })
  expect(backend.providerKeyModes("")).toEqual({ model: false, agent: false, brokered: false })
  expect(backend.providerKeyPlan({ stage: "access", mode: "model", setting: "brokered-both",
    brokered: false, available: false }).action).toBe("grant")
})

test("provider key validation precedes stale revision and limit checks", () => {
  const draft = { stage: "mutate", method: "POST", mode: "model", valid: true, matched: false,
    revisionLength: 64, nameLength: 48, count: 10, days: 90, limit: 100 } as const
  expect(backend.providerKeyPlan(draft).status).toBe(409)
  for (const change of [{ nameLength: 49 }, { revisionLength: 0 }, { days: 91 }, { limit: 101 }]) {
    expect(backend.providerKeyPlan({ ...draft, ...change }).message).toBe("Check key settings.")
  }
  expect(backend.providerKeyPlan({ ...draft, method: "DELETE", matched: true, count: 0 }).status).toBe(409)
})

test("provider admission only persists a new request, including a replay on a later day", () => {
  const now = Date.UTC(2026, 11, 25)
  const issued = backend.providerKeyPlan({ stage: "issue", now, days: 2 })
  expect(issued.expiresAt).toBe(now + 172800000)
  const facts = { stage: "meter", now, window: issued.window, count: 1, limit: 1, matched: true } as const
  expect(backend.providerKeyPlan(facts).action).toBe("grant")
  expect(backend.providerKeyPlan({ ...facts, matched: false })).toMatchObject({
    status: 429, code: "rate_limit_exceeded", message: "Daily key limit reached.",
  })
  expect(backend.providerKeyPlan({ ...facts, now: now + 86400000 }).action).toBe("reset")
})

test("provider key private input matches the prior strict schemas", () => {
  const create = z.strictObject({
    expectedRevision: z.string(), mode: z.enum(["model", "agent"]),
    name: z.string().trim().regex(/^[^\p{Cc}\p{Cf}]+$/u),
    expiresDays: z.number().int(), dailyRequests: z.number().int(),
  })
  const remove = z.strictObject({ expectedRevision: z.string(), id: z.string().uuid() })
  const draft = { expectedRevision: "", mode: "agent", name: "\uFEFF example \n", expiresDays: 90, dailyRequests: 100 }
  const extra = Object.defineProperty({ ...draft }, "extra", { enumerable: true, get() { throw Error("extra read") } })
  for (const input of [
    null, [], draft, extra, Object.create(draft), Object.assign(Object.create({ extra: true }), draft),
    { ...draft, ["__proto__"]: null }, { ...draft, mode: "Agent" }, { ...draft, expectedRevision: 0 },
    ...["\t", "a\u200Db", "a\u0085b", "a\nb", " \uD800 ", "😀".repeat(25)].map(name => ({ ...draft, name })),
    ...[null, "1", 0, -1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER, 2 ** 53].map(expiresDays => ({ ...draft, expiresDays })),
  ]) expect(backend.providerKeyCreate(input)).toEqual(create.safeParse(input).data)

  for (const id of ["00000000-0000-0000-0000-000000000000", "ffffffff-ffff-ffff-ffff-ffffffffffff",
    "FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF", "aaaaaaaa-aaaa-8aaa-Baaa-aaaaaaaaaaaa",
    "aaaaaaaa-aaaa-9aaa-Baaa-aaaaaaaaaaaa", "aaaaaaaa-aaaa-4aaa-7aaa-aaaaaaaaaaaa", "", null]) {
    const row = { expectedRevision: "initial", id }
    for (const input of [row, { ...row, extra: undefined }, { ...row, expectedRevision: null }]) {
      expect(backend.providerKeyRemove(input)).toEqual(remove.safeParse(input).data)
    }
  }
})

test("provider key create reads fields once in schema order, trimming before later getters", () => {
  const reads: string[] = []
  const draft = {
    get dailyRequests() { reads.push("limit"); return 1 },
    get expiresDays() { reads.push("days"); return 1 },
    get name() { reads.push("name"); return " x " },
    get mode() { reads.push("mode"); return "model" },
    get expectedRevision() { reads.push("revision"); return "r" },
  }
  expect(backend.providerKeyCreate(draft)?.name).toBe("x")
  expect(reads).toEqual(["revision", "mode", "name", "days", "limit"])
})

test("OpenAI selection reads a value only for one active managed candidate at the requested revision", () => {
  const entry = { integrationID: "openai", active: true, get value(): never { throw Error("premature read") } }
  const snapshot = (credentials: unknown[], managed = ["openai"]) =>
    ({ credentials, revision: 2, managed } as ProviderSnapshot)
  expect(backend.providerOpenAIKey(snapshot([entry]), 1)).toBeUndefined()
  expect(backend.providerOpenAIKey(snapshot([entry], []))).toBeUndefined()
  expect(backend.providerOpenAIKey(snapshot([entry, entry]))).toBeUndefined()
  const other = { integrationID: "other", get active(): never { throw Error("unrelated read") } }
  for (const key of ["", "!", "~".repeat(4096), "!".repeat(4097), "a b", "a\n", "é", "\x7f"]) {
    const value = { type: "key", key, toJSON(): never { throw Error("serialized credential") } }
    const row = { integrationID: "openai", active: true, value }
    expect(backend.providerOpenAIKey(snapshot([other, { ...row, active: false }, row]), 2))
      .toBe(/^[!-~]{1,4096}$/.test(key) ? key : undefined)
  }
})
