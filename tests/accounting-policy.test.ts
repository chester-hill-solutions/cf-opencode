import { describe, expect, test } from "bun:test"
import { assertAccountingPolicy } from "../src/accounting-policy"

const document = (info: Record<string, unknown>) => ({ type: "document", info })

describe("assertAccountingPolicy", () => {
  test("accepts the runtime policy after a project override", () => {
    expect(() =>
      assertAccountingPolicy([
        document({
          compaction: { background: true },
          agents: { title: { disabled: false } },
        }),
        document({
          compaction: { background: false },
          agents: { title: { disabled: true } },
        }),
      ]),
    ).not.toThrow()
  })

  test("rejects a later managed config that re-enables detached usage", () => {
    expect(() =>
      assertAccountingPolicy([
        document({
          compaction: { background: false },
          agents: { title: { disabled: true } },
        }),
        document({
          compaction: { background: true },
          agents: { title: { disabled: false } },
        }),
      ]),
    ).toThrow("compaction.background is enabled")
  })

  test("rejects a later title-agent configuration that re-enables generation", () => {
    expect(() =>
      assertAccountingPolicy([
        document({
          compaction: { background: false },
          agents: { title: { disabled: true } },
        }),
        document({ agents: { title: { disabled: false } } }),
      ]),
    ).toThrow("title agent is enabled")
  })

  test("retains a foreground policy when later documents set another compaction field", () => {
    expect(() => assertAccountingPolicy([
      document({ compaction: { background: false }, agents: { title: { disabled: true } } }),
      document({ compaction: { buffer: 4096 } }),
    ])).not.toThrow()
  })

  test("rejects missing policy and malformed config entries", () => {
    expect(() => assertAccountingPolicy([])).toThrow("enabled or missing")
    expect(() => assertAccountingPolicy([{ type: "document", info: null }])).toThrow("config document")
    expect(() =>
      assertAccountingPolicy([
        document({
          compaction: { background: false },
          agents: { title: { disabled: true } },
        }),
        { type: "directory" },
      ]),
    ).toThrow("directory entry")
  })
})
