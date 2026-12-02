import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Subprocess } from "bun"
import {
  browserTunnelFromEnv,
  browserTunnelSpec,
  startBrowserTunnel,
  type BrowserTunnelSpec,
} from "../src/browser-tunnel"

const temporary: string[] = []

afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true })
})

function directory(): string {
  const path = mkdtempSync(join(tmpdir(), "aboiteau-tunnel-"))
  temporary.push(path)
  return path
}

function tokenFile(): string {
  return join(directory(), "tcp.token")
}

function fakeChild(): { child: Subprocess; killed(): boolean } {
  let killed = false
  const child = {
    kill: () => {
      killed = true
    },
  } as unknown as Subprocess
  return { child, killed: () => killed }
}

const token = "0123456789abcdef"

describe("browser tunnel spec", () => {
  test("builds the cloudflared command and the attachment port", () => {
    const spec = browserTunnelSpec({
      hostname: "browser-dev.example.com",
      token,
      accessClientId: "abc123.access",
      accessClientSecret: "s3cret",
      tokenFile: tokenFile(),
    })
    expect(spec.port).toBe(18_765)
    expect(spec.args).toEqual([
      "access", "tcp",
      "--hostname", "browser-dev.example.com",
      "--url", "127.0.0.1:18765",
    ])
    expect(spec.env).toEqual({
      TUNNEL_SERVICE_TOKEN_ID: "abc123.access",
      TUNNEL_SERVICE_TOKEN_SECRET: "s3cret",
    })
  })

  test("keeps the Access token pair optional", () => {
    const spec = browserTunnelSpec({ hostname: "browser-dev.example.com", token, tokenFile: tokenFile() })
    expect(spec.env).toEqual({})
  })

  test("rejects a hostname with a scheme, port or path", () => {
    for (const hostname of ["https://browser.example.com", "browser.example.com:443", "browser.example.com/x"]) {
      expect(() => browserTunnelSpec({ hostname, token, tokenFile: tokenFile() })).toThrow("DNS name")
    }
  })

  test("rejects a port outside the unprivileged range", () => {
    for (const port of [80, 65_536, 1.5]) {
      expect(() => browserTunnelSpec({ hostname: "browser.example.com", port, token, tokenFile: tokenFile() })).toThrow("port")
    }
  })

  test("requires a token the bridge will accept", () => {
    expect(() => browserTunnelSpec({ hostname: "browser.example.com", token: "short", tokenFile: tokenFile() })).toThrow("16 bytes")
  })

  test("refuses half an Access service token", () => {
    expect(() =>
      browserTunnelSpec({ hostname: "browser.example.com", token, accessClientId: "abc.access", tokenFile: tokenFile() }),
    ).toThrow("together")
    expect(() =>
      browserTunnelSpec({ hostname: "browser.example.com", token, accessClientSecret: "s3cret", tokenFile: tokenFile() }),
    ).toThrow("together")
  })
})

describe("browser tunnel environment", () => {
  test("does nothing when no hostname is set", () => {
    expect(browserTunnelFromEnv({})).toBeUndefined()
  })

  test("refuses tunnel credentials without a hostname", () => {
    expect(() => browserTunnelFromEnv({ CRAB_BROWSER_TCP_TOKEN: token })).toThrow("CRAB_BROWSER_TUNNEL_HOSTNAME")
  })

  test("reads the hostname, port and service token", () => {
    const spec = browserTunnelFromEnv({
      CRAB_BROWSER_TUNNEL_HOSTNAME: "browser-dev.example.com",
      CRAB_BROWSER_TUNNEL_PORT: "19000",
      CRAB_BROWSER_TCP_TOKEN: token,
      CRAB_BROWSER_ACCESS_CLIENT_ID: "abc.access",
      CRAB_BROWSER_ACCESS_CLIENT_SECRET: "s3cret",
    }) as BrowserTunnelSpec
    expect(spec.port).toBe(19_000)
    expect(spec.args.at(-1)).toBe("127.0.0.1:19000")
  })
})

describe("browser tunnel lifecycle", () => {
  test("writes a private token file and reuses the open port", async () => {
    const path = tokenFile()
    const spec = browserTunnelSpec({ hostname: "browser.example.com", token, tokenFile: path })
    const fake = fakeChild()
    const tunnel = await startBrowserTunnel(spec, { spawn: () => fake.child, probe: async () => true })
    expect(statSync(path).mode & 0o777).toBe(0o600)
    tunnel.stop()
    expect(fake.killed()).toBe(true)
  })

  test("removes a proxy that never opens", async () => {
    const spec = browserTunnelSpec({ hostname: "browser.example.com", token, tokenFile: tokenFile() })
    const fake = fakeChild()
    await expect(
      startBrowserTunnel(spec, { spawn: () => fake.child, probe: async () => false, waitMs: 150 }),
    ).rejects.toThrow("did not open")
    expect(fake.killed()).toBe(true)
  })
})
