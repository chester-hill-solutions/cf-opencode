import { describe, expect, test } from "bun:test"
import { browserDockerArgs, browserHostSpec, browserStatusArgs, browserStopArgs } from "../src/browser-host"

const base = {
  conversation: "conv_01",
  root: "/var/lib/aboiteau/browser",
  image: "ghcr.io/chester-hill-solutions/crab-headless@sha256:abc123",
}

describe("browser host spec", () => {
  test("builds one private support directory and a read-only container", () => {
    const spec = browserHostSpec({ ...base, mode: "headed" })
    expect(spec.supportDir).toBe("/var/lib/aboiteau/browser/conv_01")
    expect(spec.containerName).toBe("aboiteau-crab-conv_01")
    expect(browserDockerArgs(spec)).toEqual([
      "run", "-d",
      "--name", "aboiteau-crab-conv_01",
      "--label", "aboiteau.browser.conversation=conv_01",
      "--user", "1001:1001",
      "--init",
      "--read-only",
      "--tmpfs", "/tmp:rw,noexec,nosuid,size=512m",
      "--memory", "4g",
      "--cpus", "2",
      "--pids-limit", "512",
      "--restart", "no",
      "-e", "HOME=/tmp",
      "-v", "/var/lib/aboiteau/browser/conv_01:/data:rw",
      base.image,
      "--agent", "--support-dir", "/data", "--chrome", "/usr/bin/chromium", "--url", "about:blank",
      "--headed",
    ])
  })

  test("defaults to headless", () => {
    const spec = browserHostSpec(base)
    expect(spec.mode).toBe("headless")
    expect(browserDockerArgs(spec)).not.toContain("--headed")
  })

  test("passes launch identity and sensitive origins", () => {
    const spec = browserHostSpec({
      ...base,
      allowedSensitive: ["https://example.com", "https://bank.example:8443"],
      identity: {
        locale: "en-CA",
        timezone: "America/Toronto",
        userAgent: "Aboiteau/1.0",
        proxy: "socks5://127.0.0.1:1080",
      },
    })
    const args = browserDockerArgs(spec)
    expect(args).toContain("--allow-sensitive")
    expect(args).toContain("https://example.com")
    expect(args).toContain("https://bank.example:8443")
    expect(args).toContain("--locale")
    expect(args).toContain("en-CA")
    expect(args).toContain("--timezone")
    expect(args).toContain("America/Toronto")
    expect(args).toContain("--user-agent")
    expect(args).toContain("Aboiteau/1.0")
    expect(args).toContain("--proxy")
    expect(args).toContain("socks5://127.0.0.1:1080")
  })

  test("rejects a sensitive origin with a path and an inline proxy credential", () => {
    expect(() => browserHostSpec({ ...base, allowedSensitive: ["https://example.com/login"] })).toThrow("exact http(s) origin")
    expect(() => browserHostSpec({ ...base, identity: { proxy: "http://user:pass@proxy.example" } })).toThrow("inline credentials")
  })

  test("rejects traversal and invalid references", () => {
    expect(() => browserHostSpec({ ...base, conversation: "../escape" })).toThrow("conversation key")
    expect(() => browserHostSpec({ ...base, root: "relative" })).toThrow("absolute")
    expect(() => browserHostSpec({ ...base, image: "bad image" })).toThrow("image reference")
    expect(() => browserHostSpec({ ...base, memory: "4gb" })).toThrow("memory")
    expect(() => browserHostSpec({ ...base, cpus: "0" })).toThrow("cpus")
  })

  test("retains argument order, duplicate normalized origins and literal host text", () => {
    const spec = browserHostSpec({
      ...base, root: "/tmp/{uid}/$&", mode: "headed", uid: 1, gid: 2147483647, pidsLimit: 1e21,
      allowedSensitive: ["HTTPS://EXAMPLE.COM:443/", "https://example.com?#"],
      identity: { proxy: "socks4://host/path?#", userAgent: "🙂".repeat(256), timezone: "Etc/GMT+5", locale: "fr-CA" },
    })
    expect(Object.isFrozen(spec)).toBe(true)
    const args = browserDockerArgs(spec)
    expect(args).toContain("/tmp/{uid}/$&/conv_01:/data:rw")
    expect(args).toContain("1:2147483647")
    expect(args).toContain("1e+21")
    expect(args.slice(-13)).toEqual([
      "--allow-sensitive", "https://example.com", "--allow-sensitive", "https://example.com",
      "--locale", "fr-CA", "--timezone", "Etc/GMT+5", "--user-agent", "🙂".repeat(256),
      "--proxy", "socks4://host/path?#", "--headed",
    ])
    expect(browserStopArgs(spec)).toEqual(["rm", "-f", spec.containerName])
    expect(browserStatusArgs(spec)).toEqual(["inspect", "--format", "{{.State.Status}}", spec.containerName])
  })

  test("rejects in read order and preserves native exceptions", () => {
    const failure = new TypeError("identity getter")
    const identity = { get proxy(): string { throw failure } }
    expect(() => browserHostSpec({ ...base, root: "/", identity })).toThrow(failure)
    expect(() => browserHostSpec({ ...base, root: "/", identity, allowedSensitive: ["bad"] }))
      .toThrow("browser sensitive origin is invalid: bad")
    expect(() => browserHostSpec({ ...base, root: "/" })).toThrow("browser support directory escaped its root")
    expect(() => browserHostSpec({ ...base, identity: { userAgent: "🙂".repeat(256) + "a" } }))
      .toThrow("browser user agent is invalid")
    expect(() => browserHostSpec({ ...base, identity: { proxy: "http://u:p@host" } }))
      .toThrow(/^browser proxy must not contain inline credentials$/)
  })
})
