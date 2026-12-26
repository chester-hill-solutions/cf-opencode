import { expect, test } from "vitest"
import { agentNameQuota, original, parseNameEdit, policySchema, requestSchema } from "../src/agent-name-quota"
import { nameSuggestions } from "../src/agent-name-suggestion"
import { agentSettingsName } from "../src/vault"

test("quota edits match the public strict schemas and preserve signed zero", () => {
  const fields = { ...original, expectedVersion: -0, limit: -0 }
  for (const value of [fields, original, null, [], Object.create(fields), { ...fields, extra: undefined },
    JSON.parse('{"model":"gpt-4o-mini","expectedVersion":0,"__proto__":null}'),
    { ...original, [Symbol()]: true }, Object.assign(Object.create({ extra: true }), original),
    { ...original, model: "gpt-6-luna", limit: 10 }, { ...original, expectedVersion: Number.MAX_SAFE_INTEGER },
    { ...original, expectedVersion: Number.MAX_SAFE_INTEGER + 1 }, { ...fields, limit: null },
    { ...fields, limit: "1" }, { ...fields, model: "\ud800" }, { ...fields, limit: 11 }]) {
    for (const policy of [false, true]) {
      const expected = (policy ? policySchema : requestSchema).safeParse(value)
      expect(parseNameEdit(value, policy)).toStrictEqual(expected.success ? expected.data : undefined)
    }
  }
  const edit = parseNameEdit(fields, true)
  expect(Object.is(edit?.expectedVersion, -0)).toBe(true)
  expect(edit && "limit" in edit && Object.is(edit.limit, -0)).toBe(true)
})

test("read declared fields once in order even after an invalid value; never read extras", () => {
  const reads: string[] = []
  const body = {
    get model() { reads.push("model"); return null },
    get expectedVersion() { reads.push("version"); return -1 },
    get limit() { reads.push("limit"); throw new Error("late") },
    get extra() { throw new Error("unexpected") },
  }
  expect(parseNameEdit(body, false)).toBeUndefined()
  expect(reads).toEqual(["model", "version"])
  reads.length = 0
  expect(() => parseNameEdit(body, true)).toThrow("late")
  expect(reads).toEqual(["model", "version", "limit"])
})

function quota(saved: unknown, method = "GET", body?: unknown) {
  const txn = { get: () => saved }
  const ctx = {
    id: { name: agentSettingsName({ tenantID: "mine", agentID: "personal" }) },
    storage: { transaction: (run: (value: typeof txn) => unknown) => run(txn) },
  }
  return agentNameQuota(new Request("https://settings/agent-name-quota", { method, body: JSON.stringify(body) }),
    ctx as unknown as Parameters<typeof agentNameQuota>[1], {} as Parameters<typeof agentNameQuota>[2])
}

test("quota rejects malformed actions before opening storage", async () => {
  const saved = { get day() { throw new Error("unexpected storage") } }
  expect((await quota(saved, "PATCH")).status).toBe(405)
  expect((await quota(saved, "POST", { ...original, limit: 0 })).status).toBe(400)
  expect((await quota(saved, "PUT", original)).status).toBe(400)
  expect((await quota(saved, "POST")).status).toBe(400)
})

test("legacy rows default only undefined fields; malformed stale rows fail before rollover", async () => {
  const stale = { day: 0, count: 10 }
  for (const value of [null, undefined, { ...stale, model: undefined, version: undefined, limit: undefined }]) {
    expect(await (await quota(value)).json()).toMatchObject({ used: 0, model: original.model, version: 0, limit: 10 })
  }
  const reads: string[] = []
  const saved = {
    get day() { reads.push("day"); return 0 },
    get count() { reads.push("count"); return 10 },
    get version() { reads.push("version"); return 2 },
    get model() { reads.push("model"); return "gpt-6-luna" },
    get limit() { reads.push("limit"); return 0 },
  }
  expect(await (await quota(saved)).json()).toMatchObject({ used: 0, version: 2, model: "gpt-6-luna", limit: 0 })
  expect(reads).toEqual(["day", "count", "version", "model", "limit"])
  for (const value of [false, [], {}, { day: 0 }, { ...stale, count: 11 }, { ...stale, count: NaN },
    { ...stale, day: Number.MAX_SAFE_INTEGER }, { ...stale, version: null }, { ...stale, model: null },
    { ...stale, limit: null }, { ...stale, extra: undefined }, { ...stale, get extra() { throw new Error("extra") } }]) {
    expect((await quota(value)).status).toBe(503)
  }
})

test("suggestions reject invalid edits before looking up provider credentials", async () => {
  const env = {} as Parameters<typeof nameSuggestions>[0]
  const agent = { tenantID: "mine", agentID: "personal" }
  expect((await nameSuggestions(env, agent, "PUT", {})).status).toBe(400)
  expect((await nameSuggestions(env, agent, "POST", { ...original, limit: 0 })).status).toBe(400)
  expect((await nameSuggestions(env, agent, "PUT", { ...original, limit: 0.5 })).status).toBe(400)
})
