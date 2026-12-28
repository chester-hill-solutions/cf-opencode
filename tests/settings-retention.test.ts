import { expect, test } from "bun:test"
import { dayScans, oauthDeadline, retention, validOAuthExpiry } from "../src/blood/api-settings-retention.js"

const now = Date.parse("2024-03-31T15:10:00Z")
const policy = retention(now)

test("retention reads reserved only on old usage keys, including syntactically valid impossible dates", () => {
  expect(policy.cutoffMs).toBe(Date.parse("2024-03-01T15:10:00Z"))
  expect(dayScans.map(scan => scan.prefix)).toEqual(["metric:", "alert:", "alertMark:", "usage:"])
  const unreadable = { get reserved(): never { throw new Error("unexpected read") } }
  for (const scan of dayScans) {
    for (const day of ["2024-03-01", "2024-03-02", "2023-2-29", "2023-02-٢٩"]) {
      expect(policy.removeDay(scan, scan.prefix + day, unreadable)).toBe(false)
    }
    const key = scan.prefix + "2023-02-29suffix"
    expect(policy.removeDay(scan, key, undefined)).toBe(true)
    if (scan.prefix === "usage:") {
      expect(policy.removeDay(scan, key, { reserved: true })).toBe(false)
      expect(() => policy.removeDay(scan, key, unreadable)).toThrow("unexpected read")
    } else expect(policy.removeDay(scan, key, unreadable)).toBe(true)
  }
})

test("only valid source dates trigger a second read, even on the cutoff", () => {
  let reads = 0
  const changing = (date: string) => ({
    get date() { return ++reads === 1 ? date : "2020-01-01" },
    get unrelated(): never { throw new Error("unreachable") },
  })
  expect(policy.removeSource(changing("2023-02-29"))).toBe(false)
  expect(reads).toBe(1)
  reads = 0
  expect(policy.removeSource(changing("2024-03-01"))).toBe(true)
  expect(reads).toBe(2)
  reads = 0
  expect(() => policy.removeSource({
    get date() { if (++reads === 2) throw new Error("compare"); return "2024-02-29" },
  })).toThrow("compare")
  expect(() => retention(NaN)).toThrow(RangeError)
})

test("OAuth equality allows neither consumption nor pruning; non-numbers skip the clock", () => {
  const original = Date.now
  let calls = 0
  Date.now = () => { calls++; return now }
  try {
    expect(oauthDeadline(now)).toBe(now + 600000)
    expect(validOAuthExpiry("expired")).toBe(false)
    expect(calls).toBe(0)
    for (const expiry of [now - 1, now, now + 1, NaN, Infinity, -Infinity]) {
      expect(policy.removeOAuth(expiry)).toBe(expiry < now)
      expect(validOAuthExpiry(expiry)).toBe(expiry > now)
    }
    expect(calls).toBe(6)
  } finally {
    Date.now = original
  }
})
