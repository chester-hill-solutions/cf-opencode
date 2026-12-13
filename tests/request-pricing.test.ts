import { expect, test } from "bun:test"
import { channelChargeBoundUSD, channelCostUSD } from "../src/provider-channel/pricing"
import { workspaceFeatures } from "../src/workspace-features"

test("channel charges preserve cache rates and the exact long-context boundary", () => {
  expect(channelCostUSD(272_000, 20, 100, 10)).toBe((271890 * 0.1 + 100 * 0.01 + 10 * 0.125 + 20 * 0.5) / 1_000_000)
  expect(channelCostUSD(272_001, 20, 100, 10)).toBe(((271891 * 0.1 + 100 * 0.01 + 10 * 0.125) * 2 + 20 * 0.75) / 1_000_000)
})

test("the fixed reservation covers the largest published rate-card combination", () => {
  const bound = channelChargeBoundUSD()
  expect(bound).toBe(0.265572)
  expect(channelCostUSD(1_045_904, 4096, 0, 1_045_904)).toBeLessThanOrEqual(bound)
  expect(bound).toBeLessThanOrEqual(0.266)
})

test("workspace flags narrow deployment defaults and never accept truthy lookalikes", () => {
  const all = { WORKSPACE_PINNED_STARTS: "true" }
  const disabled = { nameSuggestions: false, pinnedStarts: false }
  expect(workspaceFeatures(all, "x")).toEqual({ nameSuggestions: true, pinnedStarts: true })
  for (const raw of ["", "x", "[]", "null", '{"x":{}}', '{"x":{"pinnedStarts":1,"nameSuggestions":"true"}}']) {
    expect(workspaceFeatures({ ...all, WORKSPACE_FEATURE_FLAGS: raw }, "x")).toEqual(disabled)
  }
  const flags = { WORKSPACE_FEATURE_FLAGS: '{"x":{"pinnedStarts":true},"y":{"nameSuggestions":true}}' }
  expect(workspaceFeatures(flags, "x")).toEqual(disabled)
  expect(workspaceFeatures({ ...all, ...flags }, "y")).toEqual({ nameSuggestions: true, pinnedStarts: false })
  expect(workspaceFeatures({ ...all, ...flags }, "x")).toEqual({ nameSuggestions: false, pinnedStarts: true })
  expect(workspaceFeatures({ ...all, ...flags })).toEqual(disabled)
})
