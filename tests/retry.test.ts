import { describe, expect, test } from "bun:test"
import { withRetries } from "../src/retry"

describe("withRetries", () => {
  test("does not invoke a callback for empty and NaN budgets", async () => {
    let calls = 0
    for (const attempts of [0, -1, NaN]) {
      const result = withRetries(async () => ++calls, { attempts })
      expect(await result.catch(error => error)).toBeUndefined()
    }
    expect(calls).toBe(0)
  })

  test("preserves the last thrown object for a fractional attempt budget", async () => {
    const errors = [{}, {}]
    let calls = 0
    const result = withRetries(async () => { throw errors[calls++] }, { attempts: 1.5, delayMs: 0 })
    expect(await result.catch(error => error)).toBe(errors[1])
    expect(calls).toBe(2)
  })

  test("returns the first success", async () => {
    let calls = 0
    const result = await withRetries(async () => {
      calls++
      return "ok"
    }, { attempts: 3, delayMs: 1 })
    expect(result).toBe("ok")
    expect(calls).toBe(1)
  })

  test("retries until it succeeds", async () => {
    let calls = 0
    const result = await withRetries(async () => {
      calls++
      if (calls < 3) throw new Error("boom")
      return calls
    }, { attempts: 3, delayMs: 1 })
    expect(result).toBe(3)
    expect(calls).toBe(3)
  })

  test("throws the last error after exhausting attempts", async () => {
    let calls = 0
    await expect(
      withRetries(async () => {
        calls++
        throw new Error(`boom ${calls}`)
      }, { attempts: 2, delayMs: 1 }),
    ).rejects.toThrow("boom 2")
    expect(calls).toBe(2)
  })
})
