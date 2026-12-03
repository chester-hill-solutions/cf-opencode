import { test, expect } from "bun:test"
import { runOwnedProcessStopDryCheck } from "./portable-native-interruption.mjs"

test("owned subprocess stop recognizes exit without signaling another PID", async () => {
  const result = await runOwnedProcessStopDryCheck()
  expect(result.stopped).toBe(true)
  expect(result.exitCode).not.toBe(0)
  expect(["absent", "zombie", "identity-changed"]).toContain(result.reapObservation)
})
