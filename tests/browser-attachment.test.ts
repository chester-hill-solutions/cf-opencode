import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs"
import { createServer, type Server } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  BROWSER_DISCOVERY_FILE,
  browserAttachmentConfig,
  browserAttachmentEnv,
  browserMcpCommand,
  readBrowserDiscovery,
  waitForBrowserDiscovery,
} from "../src/browser-attachment"

const temporary: string[] = []
const servers: Server[] = []

afterEach(() => {
  for (const server of servers.splice(0)) server.close()
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true })
})

function directory(): string {
  const path = mkdtempSync(join(tmpdir(), "aboiteau-browser-"))
  temporary.push(path)
  return path
}

function executable(root: string): string {
  const path = join(root, "crab-mcp")
  writeFileSync(path, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
  chmodSync(path, 0o755)
  return path
}

async function socket(root: string, name = "read.sock"): Promise<string> {
  const path = join(root, name)
  const server = createServer()
  servers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(path, resolve)
  })
  return path
}

function discovery(support: string, socket: string, overrides: Record<string, unknown> = {}): void {
  writeFileSync(join(support, BROWSER_DISCOVERY_FILE), JSON.stringify({
    protocol_version: 1,
    scope: "headless-agent-browser",
    pid: 4242,
    socket,
    profile_id: "profile_test",
    ...overrides,
  }))
}

describe("browser attachment config", () => {
  test("stays disabled without the explicit flag", () => {
    expect(browserAttachmentConfig({ CRAB_BROWSER_MCP: "/bin/true" })).toEqual({
      enabled: false,
      reason: "disabled",
    })
  })

  test("requires the bridge binary", () => {
    expect(browserAttachmentConfig({ CRAB_BROWSER_ENABLED: "1" })).toEqual({
      enabled: false,
      reason: "CRAB_BROWSER_MCP is not set",
    })
  })

  test("blocks a required browser without a bridge path", () => {
    expect(() => browserAttachmentConfig({ CRAB_BROWSER_ENABLED: "1", CRAB_BROWSER_REQUIRED: "1" }))
      .toThrow("CRAB_BROWSER_MCP is required")
  })

  test("accepts a shared support directory", () => {
    const root = directory()
    const support = join(root, "support")
    mkdirSync(support)
    const config = browserAttachmentConfig({
      CRAB_BROWSER_ENABLED: "1",
      CRAB_BROWSER_MCP: executable(root),
      CRAB_BROWSER_SUPPORT_DIR: support,
      CRAB_BROWSER_MODE: "headed",
    })
    expect(config).toMatchObject({
      enabled: true,
      required: false,
      mode: "headed",
      transport: "support-dir",
      supportDir: support,
    })
  })

  test("rejects both transports at once", () => {
    const root = directory()
    const support = join(root, "support")
    mkdirSync(support)
    expect(() => browserAttachmentConfig({
      CRAB_BROWSER_ENABLED: "1",
      CRAB_BROWSER_MCP: executable(root),
      CRAB_BROWSER_SUPPORT_DIR: support,
      CRAB_BROWSER_TCP: "127.0.0.1:7777",
      CRAB_BROWSER_TOKEN_FILE: join(root, "token"),
    })).toThrow("exactly one")
  })

  test("requires a private token file for TCP", () => {
    const root = directory()
    const token = join(root, "token")
    writeFileSync(token, "0123456789abcdef")
    chmodSync(token, 0o644)
    expect(() => browserAttachmentConfig({
      CRAB_BROWSER_ENABLED: "1",
      CRAB_BROWSER_MCP: executable(root),
      CRAB_BROWSER_TCP: "127.0.0.1:7777",
      CRAB_BROWSER_TOKEN_FILE: token,
    })).toThrow("must not be accessible")
    chmodSync(token, 0o600)
    expect(browserAttachmentConfig({
      CRAB_BROWSER_ENABLED: "1",
      CRAB_BROWSER_MCP: executable(root),
      CRAB_BROWSER_TCP: "127.0.0.1:7777",
      CRAB_BROWSER_TOKEN_FILE: token,
    })).toMatchObject({ transport: "tcp", tcp: "127.0.0.1:7777" })
  })

  test("maps only the attachment values into the child environment", () => {
    const config = {
      enabled: true as const,
      required: false,
      mode: "headless" as const,
      transport: "support-dir" as const,
      mcp: "/usr/local/bin/crab-mcp",
      supportDir: "/var/lib/aboiteau/run/browser",
    }
    expect(browserAttachmentEnv(config)).toEqual({
      CRAB_BROWSER_MCP: "/usr/local/bin/crab-mcp",
      CRAB_BROWSER_SUPPORT_DIR: "/var/lib/aboiteau/run/browser",
    })
  })
})

describe("browser discovery", () => {
  test("reads a valid record and its socket", async () => {
    const root = directory()
    const socketPath = await socket(root)
    discovery(root, socketPath)
    expect(readBrowserDiscovery(root)).toEqual({
      protocolVersion: 1,
      scope: "headless-agent-browser",
      socket: socketPath,
      pid: 4242,
      profileId: "profile_test",
    })
  })

  test("maps only the container socket for the advertised pid to the host mount", async () => {
    const root = directory()
    const run = join(root, "run-4242")
    mkdirSync(run)
    const socketPath = await socket(run)
    discovery(root, "/data/run-4242/read.sock")
    expect(readBrowserDiscovery(root).socket).toBe(socketPath)
    for (const path of ["/data/run-42/read.sock", "/other/run-4242/read.sock", "/data/../data/run-4242/read.sock"]) {
      discovery(root, path)
      expect(() => readBrowserDiscovery(root)).toThrow("outside the support directory")
    }
  })

  test("rejects a container mount redirected outside the conversation", async () => {
    const root = directory()
    const elsewhere = directory()
    await socket(elsewhere)
    symlinkSync(elsewhere, join(root, "run-4242"))
    discovery(root, "/data/run-4242/read.sock")
    expect(() => readBrowserDiscovery(root)).toThrow("outside the support directory")
  })

  test("rejects a socket outside the support directory", async () => {
    const root = directory()
    const elsewhere = directory()
    const socketPath = await socket(elsewhere)
    discovery(root, socketPath)
    expect(() => readBrowserDiscovery(root)).toThrow("outside the support directory")
  })

  test("rejects the wrong protocol or scope", async () => {
    const root = directory()
    const socketPath = await socket(root)
    discovery(root, socketPath, { protocol_version: 2 })
    expect(() => readBrowserDiscovery(root)).toThrow("protocol version")
    discovery(root, socketPath, { scope: "desktop" })
    expect(() => readBrowserDiscovery(root)).toThrow("scope")
  })

  test("waits for a discovery record that appears late", async () => {
    const root = directory()
    const socketPath = await socket(root)
    setTimeout(() => discovery(root, socketPath), 120)
    const record = await waitForBrowserDiscovery(root, 2_000, 20)
    expect(record.socket).toBe(socketPath)
  })

  test("reports a missing record after the timeout", async () => {
    const root = directory()
    await expect(waitForBrowserDiscovery(root, 50, 10)).rejects.toThrow("missing")
  })
})

test("command skips startup flags and keeps JavaScript port spellings", () => {
  const root = directory()
  const mcp = executable(root)
  const token = join(root, "token")
  writeFileSync(token, "", { mode: 0o600 })
  const env = {
    CRAB_BROWSER_MCP: mcp,
    CRAB_BROWSER_ENABLED: "0",
    CRAB_BROWSER_MODE: "invalid",
    CRAB_BROWSER_TOKEN_FILE: token,
  }
  for (const tcp of ["[::1]:65535", "x:+1", "x:0x10", "x:1e2", "::42"]) {
    expect(browserMcpCommand({ ...env, CRAB_BROWSER_TCP: tcp })).toEqual([mcp, "--tcp", tcp, "--token-file", token])
  }
  for (const tcp of ["x:0", "x:65536", ":1", "x:1.5", "x:\u00a01"]) {
    expect(() => browserMcpCommand({
      ...env, CRAB_BROWSER_TCP: tcp,
      get CRAB_BROWSER_TOKEN_FILE(): string { throw new Error("premature token lookup") },
    })).toThrow("CRAB_BROWSER_TCP must be host:port")
  }
})

test("discovery checks version, scope, pid and path before socket lookup", () => {
  const root = directory()
  discovery(root, "relative", { protocol_version: 0, scope: null, pid: -1 })
  expect(() => readBrowserDiscovery(root)).toThrow("protocol version")
  discovery(root, "relative", { scope: null, pid: -1 })
  expect(() => readBrowserDiscovery(root)).toThrow("scope")
  discovery(root, "relative", { pid: 1.5 })
  expect(() => readBrowserDiscovery(root)).toThrow("pid")
  discovery(root, "relative", { pid: 2 ** 53 })
  expect(() => readBrowserDiscovery(root)).toThrow("absolute path")
  discovery(root, join(root, "..prefix"))
  expect(() => readBrowserDiscovery(root)).toThrow("outside")
})
