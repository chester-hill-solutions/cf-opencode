import { expect, test } from "bun:test"
import { operatorInventory } from "../src/blood/api-settings-sources.js"
import type { UsageSource } from "../src/settings-usage-ledger.js"

const key = (id: string, owner = "o") => `usage-source:${JSON.stringify([owner, "s", id])}`
const base = { date: "2024-02-29", input: 1, output: -0, costUSD: Number.MIN_VALUE }

test("source inventory preserves order, UTF-16 identity and a single positive blocker", () => {
  const id = "😀".repeat(128)
  const row: UsageSource = {
    ...base, operatorReceiptID: "\udfff", sourceKind: "operator_observed", assistantMessageID: " \ud800 ",
    updatedAt: 5,
  }
  const result = operatorInventory(new Map([
    [key(id), row], [key("\ud800"), { ...base, date: "2023-01-01" }],
    [key(id + "x"), row], [key("\ufeff"), row], [key("x", "\ud800"), row],
  ]), "o", "s")
  expect(result.sources.map(source => source.sourceID)).toEqual(["\ud800", id])
  expect(JSON.stringify(result.sources[1])).toBe(JSON.stringify({
    sourceID: id, date: base.date, costUSD: base.costUSD, input: 1, output: -0,
    assistantMessageID: " \ud800 ", sourceKind: "operator_observed", operatorReceiptID: "\udfff",
  }))
  expect(Object.is(result.sources[1]?.output, -0)).toBe(true)
  expect(result.observedActualBlockers).toEqual(["existing_positive_session_source"])
  expect(result.sourceBlockers).toEqual(Array(2).fill("malformed_source_inventory"))
  expect(operatorInventory(new Map([[key("x", "\ud800"), row]]), "\ufffd", "s").sources).toEqual([])
})

test("foreign and malformed sources skip unreachable reads, including unrelated stored state", () => {
  const unreadable = new Proxy(base, { get() { throw new Error("unreachable") } })
  const entries = new Map<string, UsageSource>([
    [key("", "foreign"), unreadable], [key(""), unreadable], ["usage-source:bad", unreadable],
    ['usage-source:["foreign","s",1]', unreadable],
    [key("date"), { ...base, date: "2023-02-29", get input(): number { throw new Error("input") } }],
    [key("amount"), { ...base, input: Infinity, get assistantMessageID(): string { throw new Error("id") } }],
    [key("ref"), { ...base, assistantMessageID: " ", get sourceKind(): never { throw new Error("kind") } }],
    [key("ok"), { ...base, get updatedAt(): never { throw new Error("metadata") } }],
  ])
  const result = operatorInventory(entries, "o", "s")
  expect(result.sourceBlockers).toEqual(Array(6).fill("malformed_source_inventory"))
  expect(result.sources).toEqual([{ sourceID: "ok", ...base }])
})

const reads = [
  "date", "costUSD", "input", "output",
  "assistantMessageID", "assistantMessageID", "sourceKind", "sourceKind", "sourceKind",
  "operatorReceiptID", "operatorReceiptID",
  "date", "costUSD", "input", "output",
  "assistantMessageID", "assistantMessageID", "sourceKind", "sourceKind", "operatorReceiptID", "operatorReceiptID",
]

test("source projection re-reads getters and derives positive usage from projected amounts", () => {
  const values = [
    base.date, 1, 2, 3, "", "message", "native", "other", "operator_observed", "", "receipt",
    "2025-01-01", -0, 0, 0, "present", "\ud800", "present", "native", "present", "changed",
  ]
  const seen: PropertyKey[] = []
  const row = new Proxy(base, {
    get(_, field) {
      seen.push(field)
      return values[seen.length - 1]
    },
  })
  const result = operatorInventory(new Map([[key("\ufeffid"), row]]), "o", "s")
  expect(seen).toEqual(reads)
  expect(result.sources).toEqual([{
    sourceID: "\ufeffid", date: "2025-01-01", costUSD: -0, input: 0, output: 0,
    assistantMessageID: "\ud800", sourceKind: "native", operatorReceiptID: "changed",
  }])
  expect(result.observedActualBlockers).toEqual([])
})

test("source validation and projection stop at each throwing getter in order", () => {
  for (let stop = 1; stop <= reads.length; stop++) {
    const seen: PropertyKey[] = []
    const failure = new Error(`read ${stop}`)
    const row = new Proxy<UsageSource>({
      ...base, assistantMessageID: "message", sourceKind: "operator_observed", operatorReceiptID: "receipt",
    }, {
      get(target, field) {
        seen.push(field)
        if (seen.length === stop) throw failure
        return Reflect.get(target, field)
      },
    })
    expect(() => operatorInventory(new Map([[key("id"), row]]), "o", "s")).toThrow(failure)
    expect(seen).toEqual(reads.slice(0, stop))
  }
})
