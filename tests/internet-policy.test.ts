import { describe, expect, it } from "bun:test"
import { allowsInternetHost, internetHostname, internetPolicy, parseInternetPolicy, type InternetPolicy } from "../src/internet-policy"

const filtered = (...hosts: string[]): InternetPolicy => ({ mode: "filtered", hosts })
const off: InternetPolicy = { mode: "off", hosts: [] }

describe("sandbox Internet rules", () => {
  it("matches anchored public DNS names and label ranges with a bounded regex interpreter", () => {
    const policy = [filtered(String.raw`^api[0-9]?\.example\.com$|cdn\.example\.org`, String.raw`[a-z0-9-]+\.registry\.example\.com`)]
    for (const name of ["API.EXAMPLE.COM.", "api7.example.com", "cdn.example.org", "my-lib.registry.example.com"]) {
      expect(allowsInternetHost(policy, name)).toBe(true)
    }
    for (const name of ["api.example.com.org", "api71.example.com", "example.com", "apiXexample.com", "x.cdn.example.org", "a.b.registry.example.com"]) {
      expect(allowsInternetHost(policy, name)).toBe(false)
    }
    expect(allowsInternetHost([filtered("a*".repeat(90) + "b.*")], "a".repeat(62) + ".example.org")).toBe(false)
  })

  it("rejects malformed or unsafe expressions instead of relaxing them", () => {
    for (const pattern of ["", "[]", "x|", "x++", "[z-a]", "a**", ".*(?=x)", "(.*)+", "example.org/path", "a\nb", "\\1", "x".repeat(201)]) {
      expect(parseInternetPolicy(filtered(pattern))).toHaveProperty("error")
    }
    for (const policy of [null, filtered(), filtered(...Array(33).fill(".*")), { mode: "on", hosts: ["bad"] }, { mode: "unknown", hosts: [] }]) {
      expect(parseInternetPolicy(policy)).toHaveProperty("error")
    }
  })

  it("keeps operator and owner restrictions independent and blocks private or noncanonical inputs even under a wildcard", () => {
    const both = internetPolicy({ internetBounds: filtered(".*example.com"), internet: filtered("api.*") })
    expect(allowsInternetHost(both, "api.example.com")).toBe(true)
    expect(allowsInternetHost(both, "www.example.com")).toBe(false)
    expect(allowsInternetHost(both, "api.example.org")).toBe(false)
    expect(allowsInternetHost([off, ...both], "api.example.com")).toBe(false)
    expect(internetPolicy({})).toEqual([])
    expect(() => internetPolicy({ internet: filtered() })).toThrow()
    for (const name of ["localhost", "a.localhost", "metadata.google.internal", "169.254.169.254", "::1", "127.1", "127.0.0.0x1", "x.lan", "host:443", "a@b.com", "a..b.com", "example.com.."]) {
      expect(internetHostname(name)).toBeUndefined()
      expect(allowsInternetHost([filtered(".*")], name)).toBe(false)
    }
  })
})
