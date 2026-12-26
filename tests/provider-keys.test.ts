import { expect, test } from "bun:test"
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
