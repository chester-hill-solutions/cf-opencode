import { expect, test } from "bun:test"
import { runEndurance } from "../bench/blood-endurance"

test("overlapping admissions drain each tenant FIFO after cancellation and a pre-dispatch crash", async () => {
  const result = await runEndurance(32)
  expect(result).toMatchObject({ tenants: 4, completed: 128, cancelled: 4, recovered: 1 })
  expect(result.refused).toBeGreaterThan(0)
  expect(result.attempts).toBe(result.completed + result.recovered + result.refused)
  expect(result.meteredMs).toBeGreaterThan(17 * result.completed)
})
