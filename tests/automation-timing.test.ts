import { backend } from "../src/blood/backend"
import { wasm } from "../src/blood/runtime"
import { expect, test } from "bun:test"
import { previewSchema, saveSchema } from "../src/automation-timing"

const timing = { localTime: "23:59", timeZone: "UTC" }
const save = { ...timing, expectedRevision: null, expectedProfileID: " p ", expectedBindingID: null, task: " run ", enabled: false }

test("timing schemas preserve getter and issue order without reading extra values", () => {
  const reads: PropertyKey[] = []
  const result = previewSchema.safeParse(new Proxy({
    localTime: "24:00", timeZone: "", cron: "\t", count: 2,
    get extra(): never { throw Error("extra read") },
  }, { get(target, key) { reads.push(key); return Reflect.get(target, key) } }))
  expect(reads).toEqual(["localTime", "timeZone", "cron", "count"])
  expect(result.error?.issues.map(({ path, code }) => [path, code])).toEqual([
    [["localTime"], "invalid_format"], [["timeZone"], "too_small"], [["cron"], "too_small"],
    [["count"], "invalid_value"], [[], "unrecognized_keys"],
  ])
  expect(result.error?.issues[0]).toMatchObject({ pattern: String(/^(?:[01]\d|2[0-3]):[0-5]\d$/) })
  const calls: PropertyKey[] = []
  const data = saveSchema.parse(new Proxy({ ...save, cron: " 0  9 * jan\tmon ", expectedRuleID: undefined }, {
    get(target, key) { calls.push(key); return Reflect.get(target, key) },
  }))
  expect(calls).toEqual(["localTime", "timeZone", "cron", "expectedRevision", "expectedRuleID",
    "expectedProfileID", "expectedBindingID", "task", "enabled", "scheduleEnabled",
    "missedRunPolicy", "slackDelivery", "expectedSlackDestinationURL"])
  expect(data).toStrictEqual({ ...save, task: "run", cron: "0 9 * JAN MON", expectedRuleID: undefined })
  expect(() => saveSchema.parse({ ...save, get task(): never { throw Error("getter") } })).toThrow("getter")
})

test("transport accepts code-point boundaries and defers schedule semantics", () => {
  const preview = { ...timing, count: 3, timeZone: "😀".repeat(128), cron: "ß".repeat(160) }
  expect(previewSchema.parse(preview).cron).toBe("SS".repeat(160))
  expect(previewSchema.parse({ ...timing, cron: null })).toStrictEqual({ ...timing, cron: null })
  for (const patch of [{ timeZone: preview.timeZone + "x" }, { cron: preview.cron + "x" },
    { localTime: "12:60" }, { count: null }, { enabled: true }]) {
    expect(previewSchema.safeParse({ ...preview, ...patch }).success).toBe(false)
  }
  const full = { ...save, expectedRevision: Number.MAX_SAFE_INTEGER, expectedRuleID: "00000000-0000-4000-8000-000000000001",
    scheduleEnabled: false, slackDelivery: true, missedRunPolicy: "catch-up-once" as const, expectedSlackDestinationURL: "😀".repeat(512) }
  expect(saveSchema.parse(full)).toStrictEqual({ ...full, task: "run" })
  for (const patch of [{ expectedRevision: undefined }, { expectedRevision: 0 }, { expectedRevision: 1.5 },
    { expectedRevision: 2 ** 53 }, { expectedRuleID: "bad" }, { expectedBindingID: "" }, { expectedProfileID: "" },
    { expectedBindingID: undefined }, { task: " " }, { enabled: 0 }, { count: 3 }, { missedRunPolicy: "other" },
    { scheduleEnabled: null }, { slackDelivery: null }, { expectedSlackDestinationURL: full.expectedSlackDestinationURL + "x" }]) {
    expect(saveSchema.safeParse({ ...full, ...patch }).success).toBe(false)
  }
})

test("saved automation plans do not retain private task or destination text", () => {
  const task = crypto.randomUUID()
  const destination = "https://example.org/" + crypto.randomUUID()
  const input = { ...save, task, expectedSlackDestinationURL: destination }
  backend.automationTimingSavedRulePlan(input, null, 0, destination)
  expect(Buffer.from(wasm.memory.buffer).includes(task)).toBe(false)
  expect(Buffer.from(wasm.memory.buffer).includes(destination)).toBe(false)
  backend.automationTimingCadence(input)
  expect(Buffer.from(wasm.memory.buffer).includes(task)).toBe(false)
})
