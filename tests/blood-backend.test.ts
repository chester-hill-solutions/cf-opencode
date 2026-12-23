import { describe, expect, test } from "bun:test"
import { bearerAuthorized, bytesToHex, constantTimeEqual } from "../src/control-auth"
import { linkStaysInside, safeArchiveMembers } from "../src/tar"
import { safeDecode } from "../src/conversation-key"
import { parseCron } from "../src/automation-cron"
import { allowsInternetHost, internetHostname, parseInternetPolicy } from "../src/internet-policy"
import { backend } from "../src/blood/backend"

describe("Blood backend portal", () => {
  test("grows its shared input and output buffers for large strings", () => {
    const left = "a".repeat(20_000)
    const right = "a".repeat(20_000)
    expect(constantTimeEqual(left, right)).toBe(true)
    expect(constantTimeEqual(left, right.slice(0, 19_999))).toBe(false)
    expect(bearerAuthorized("Bearer " + left, left)).toBe(true)
    expect(safeArchiveMembers(("./src/" + "x".repeat(16_000) + ".ts\n").repeat(4))).toBe(true)
    expect(linkStaysInside("/" + left, "/" + left + "/child")).toBe(true)
  })

  test("reports malformed percent escapes as undefined", () => {
    expect(safeDecode("tenant%3At1")).toBe("tenant:t1")
    expect(safeDecode("%E2%9C%93")).toBe("✓")
    expect(safeDecode("%")).toBeUndefined()
    expect(safeDecode("%ZZ")).toBeUndefined()
    expect(safeDecode("%FF")).toBeUndefined()
  })

  test("renders cron descriptions and matches through Blood", () => {
    const cron = parseCron("*/15 9 * * 1-5")
    expect(cron.description).toBe("Every 15 minutes during hours 09 · weekdays")
    expect(cron.matches(new Date(Date.UTC(2026, 0, 15, 14, 0)))).toBe(true)
    expect(cron.matches(new Date(Date.UTC(2026, 0, 18, 14, 0)))).toBe(false)
    expect(() => parseCron("0 24 * * *")).toThrow("Invalid five-field cron expression")
  })

  test("refuses private and non-ASCII hostnames in Blood", () => {
    expect(internetHostname("API.Example.COM.")).toBe("api.example.com")
    expect(internetHostname("café.example.com")).toBeUndefined()
    expect(parseInternetPolicy({ mode: "filtered", hosts: ["[]"] }))
      .toEqual({ error: "Use a whole-host pattern with letters, digits, hyphens, escaped dots, character classes, *, +, ? or |. Groups and other escapes are unsupported." })
    expect(allowsInternetHost([{ mode: "filtered", hosts: ["api.*"] }], "api.example.com")).toBe(true)
    expect(allowsInternetHost([{ mode: "filtered", hosts: ["api.*"] }], "localhost")).toBe(false)
  })

  test("encodes bytes as lowercase hex", () => {
    expect(bytesToHex(new Uint8Array([0, 10, 255]))).toBe("000aff")
  })

  test("exposes the same behaviour directly from the Blood module", () => {
    expect(backend.budgetExceeded(5, 5)).toBe(true)
    expect(backend.retryAfterSeconds("3600", 30)).toBe(30)
    expect(backend.queueCapacity(101)).toBe(10)
    expect(backend.safeDecode("%E2%9C%93")).toBe("✓")
  })
})
