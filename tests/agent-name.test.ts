import { expect, test } from "bun:test"
import { MAX_AGENT_NAME_LENGTH, normalizeAgentName } from "../src/agent-name"

test("agent display names use NFC and Unicode scalar limits", () => {
  const limit: 64 = MAX_AGENT_NAME_LENGTH
  const trees = "🌲".repeat(limit)
  expect(normalizeAgentName("　Rene\u0301\u00a0\u202f North ")).toBe("René North")
  expect(normalizeAgentName("e\u0301".repeat(limit))).toBe("é".repeat(limit))
  expect(normalizeAgentName(trees)).toBe(trees)
  expect(normalizeAgentName("©")).toBe("©")
  expect(normalizeAgentName("Ⅳ")).toBe("Ⅳ")
  expect(normalizeAgentName("A\ufffd")).toBe("A\ufffd")
  for (const value of [undefined, null, 3, {}, "", "　", "?!", "\u0301", "A\ud800", "\udfffA",
    "A\t", "\nA", "A\u200d", "\ufeffA", "A\u2028", "A\u2029", trees + "!", trees + " A"]) {
    expect(normalizeAgentName(value)).toBeUndefined()
  }
})
