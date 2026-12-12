import { expect, test } from "bun:test"
import { chatModelOptions, readCatalog, standardSignInMethods } from "./provider-catalog.ts"

test("chat choices preserve nested IDs, variants and availability without provider settings", () => {
  const input = {
    providerID: "custom", name: "Model", id: "org/model", enabled: true, headers: { authorization: "secret" },
    variants: [{ id: "fast", body: { secret: "not for display" } }], settings: { apiKey: "secret" },
  }
  const result = chatModelOptions([input, { ...input, type: "image" }, { ...input, id: "future", enabled: false, variants: [] }])
  const base = { providerID: "custom", name: "Model", id: "org/model", enabled: true }
  expect(result).toEqual([
    { ...base, ref: "custom/org/model" }, { ...base, ref: "custom/org/model#fast" },
    { ...base, ref: "custom/future", id: "future", enabled: false },
  ])
})

test("standard authentication choices preserve native method IDs and omit credentials and form internals", () => {
  expect(standardSignInMethods([
    { type: "env", names: ["TOKEN"] },
    { type: "key" },
    { type: "key", form: [{ type: "string", key: "endpoint", required: true }] },
    { type: "oauth", label: "Account", id: "device", form: [{ type: "string", key: "server", default: "issuer", hidden: true }] },
    { type: "external", label: "External", id: "shell" },
  ])).toEqual([{ type: "key", id: "key", label: "API key" }, { type: "oauth", id: "device", label: "Account" }])
})

test("cold discovery tolerates empty then partial snapshots and bounds waiting for genuinely empty results", async () => {
  const replies = [[], ["partial"], ["partial", "complete"]]
  const delays: number[] = []
  const pause = async (delay: number) => { delays.push(delay) }
  const read = () => readCatalog(async () => replies.shift() ?? [], data => data.includes("complete"), pause)
  expect(await read()).toEqual(["partial", "complete"])
  expect(delays).toEqual([100, 200])
  expect(await read()).toEqual([])
  expect(delays.slice(2)).toEqual([100, 200, 400, 800, 1600])
  await expect(readCatalog(async () => { throw new Error("offline") }, () => false, pause)).rejects.toThrow("offline")
  expect(delays).toHaveLength(7)
})
