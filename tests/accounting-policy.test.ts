import { describe, expect, test } from "bun:test"
import {
  assertAccountingPolicy,
  assertOpenCodeVersion,
  EXPECTED_OPENCODE_VERSION,
  verifyAccountingPolicy,
} from "../src/accounting-policy"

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

describe("assertOpenCodeVersion", () => {
  test("accepts the pinned runtime", () => {
    expect(() => assertOpenCodeVersion(EXPECTED_OPENCODE_VERSION)).not.toThrow()
  })

  test("rejects an image from another OpenCode generation", () => {
    expect(() => assertOpenCodeVersion("2.2.5")).toThrow(
      `runs OpenCode 2.2.5, but this Worker requires ${EXPECTED_OPENCODE_VERSION}`,
    )
  })

  test("skips when the runtime cannot report a version", () => {
    expect(() => assertOpenCodeVersion(undefined)).not.toThrow()
    expect(() => assertOpenCodeVersion("")).not.toThrow()
  })
})

describe("assertAccountingPolicy with a server version", () => {
  test("names the skew in the policy error", () => {
    expect(() =>
      assertAccountingPolicy([document({ compaction: { background: true } })], "2.2.5"),
    ).toThrow("the runtime reports OpenCode 2.2.5")
  })
})

describe("verifyAccountingPolicy", () => {
  const ok = [document({ compaction: { background: false }, agents: { title: { disabled: true } } })]
  const bad = [document({ compaction: { background: true } })]

  test("passes a healthy policy without asking for the runtime version", async () => {
    let infoCalls = 0
    await expect(verifyAccountingPolicy({
      config: { get: async () => ok },
      server: { info: async () => { infoCalls += 1; return { version: EXPECTED_OPENCODE_VERSION } } },
    })).resolves.toBeUndefined()
    expect(infoCalls).toBe(0)
  })

  test("fails closed on an older image", async () => {
    await expect(verifyAccountingPolicy({
      config: { get: async () => bad },
      server: { info: async () => ({ version: "2.2.5" }) },
    })).rejects.toThrow("runs OpenCode 2.2.5")
  })

  test("names a matching runtime when the policy itself is wrong", async () => {
    await expect(verifyAccountingPolicy({
      config: { get: async () => bad },
      server: { info: async () => ({ version: EXPECTED_OPENCODE_VERSION }) },
    })).rejects.toThrow(`the runtime reports OpenCode ${EXPECTED_OPENCODE_VERSION}`)
  })

  test("still rejects a bad policy when server info is unavailable", async () => {
    await expect(verifyAccountingPolicy({
      config: { get: async () => bad },
      server: { info: async () => { throw new Error("info unavailable") } },
    })).rejects.toThrow("compaction.background is enabled")
  })
})
