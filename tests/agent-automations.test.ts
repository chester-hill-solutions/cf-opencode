import { expect, test } from "bun:test"
import { AUTOMATION_PAGE_SIZE } from "../src/automation-index"
import { backend } from "../src/blood/backend"

test("agent automation registry gates reject oversized pages and mismatched continuations", () => {
  expect(backend.agentAutomationsCursor(2, true)).toBe(false)
  expect(backend.agentAutomationsSize(null, AUTOMATION_PAGE_SIZE)).toBe(false)
  expect(backend.agentAutomationsSize(Array(AUTOMATION_PAGE_SIZE + 1), AUTOMATION_PAGE_SIZE)).toBe(false)
  expect(backend.agentAutomationsRegistry(true, "a", true, "b")).toBe(false)
  expect(backend.agentAutomationsRegistry(false, null, false)).toBe(false)
  expect(backend.agentAutomationsRegistry(true, "a", true, "a")).toBe(true)
})

test("agent automation schedule validation and cleanup preserve failed reads", () => {
  expect(backend.agentAutomationsContract()).toMatchObject({
    cursorStatus: 400, invalidCursor: "Invalid cursor.", timeout: 8000, legacyDiscoveryLimited: true,
    cacheControl: "private, no-store", invalidRegistry: "Invalid automation registry",
  })
  expect(backend.agentAutomationsSchedule(null)).toBe(true)
  expect(backend.agentAutomationsSchedule({ rule: {}, runs: [] })).toBe(true)
  expect(backend.agentAutomationsSchedule({ rule: {}, runs: {} })).toBe(false)
  expect(backend.agentAutomationsRow(false, false, true)).toBe("unavailable")
  expect(backend.agentAutomationsRow(true, false, true)).toBe("item")
  expect(backend.agentAutomationsRow(true, true, true)).toBe("forget")
  expect(backend.agentAutomationsRow(true, true, false)).toBe("keep")
})
