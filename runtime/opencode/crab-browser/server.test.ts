import { describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin from "./server.ts"

type SetupContext = Parameters<typeof plugin.setup>[0]

const NAMES = [
  "CRAB_BROWSER_MCP",
  "CRAB_BROWSER_SUPPORT_DIR",
  "CRAB_BROWSER_TCP",
  "CRAB_BROWSER_TOKEN_FILE",
] as const

const CONFIG = {
  type: "local",
  command: [process.execPath],
  timeout: { startup: 15_000, execution: 120_000 },
}

async function withEnvironment(values: Partial<Record<(typeof NAMES)[number], string>>, run: () => Promise<void>): Promise<void> {
  const saved = NAMES.map(name => [name, process.env[name]] as const)
  for (const name of NAMES) delete process.env[name]
  Object.assign(process.env, values)
  try {
    await run()
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

async function withFixture(run: (paths: { support: string; token: string; insecure: string }) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "aboiteau-crab-browser-"))
  try {
    const support = join(root, "support")
    await mkdir(support)
    const token = join(root, "token")
    await writeFile(token, `${"x".repeat(32)}\n`, { mode: 0o600 })
    const insecure = join(root, "insecure")
    await writeFile(insecure, `${"x".repeat(32)}\n`, { mode: 0o644 })
    await run({ support, token, insecure })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

function fakeMcp() {
  const servers = new Map<string, unknown>()
  const order: string[] = []
  const editor = {
    list: () => [...servers.entries()],
    get: (name: string) => servers.get(name),
    set: (name: string, config: unknown) => {
      servers.set(name, config)
      order.push(`set:${name}`)
    },
    update: () => {},
    remove: (name: string) => {
      servers.delete(name)
      order.push(`remove:${name}`)
    },
  }
  const mcp = {
    transform: async (callback: (value: typeof editor) => void) => {
      callback(editor)
      return { dispose: async () => {} }
    },
    reload: async () => {
      order.push("reload")
    },
    list: async () => [],
  }
  return { context: { mcp } as unknown as SetupContext, order, servers }
}

describe("crab browser plugin", () => {
  test("attaches a local MCP server for a shared support directory", async () => {
    await withFixture(async ({ support }) => {
      await withEnvironment({ CRAB_BROWSER_MCP: process.execPath, CRAB_BROWSER_SUPPORT_DIR: support }, async () => {
        const { context, order, servers } = fakeMcp()
        await plugin.setup(context)
        expect(servers.get("crab-browser")).toEqual({ ...CONFIG, command: [process.execPath, "--support-dir", support] })
        expect(order).toEqual(["set:crab-browser", "reload"])
      })
    })
  })

  test("attaches an authenticated TCP endpoint without forwarding the token", async () => {
    await withFixture(async ({ token }) => {
      await withEnvironment({ CRAB_BROWSER_MCP: process.execPath, CRAB_BROWSER_TCP: "127.0.0.1:7777", CRAB_BROWSER_TOKEN_FILE: token }, async () => {
        const { context, servers } = fakeMcp()
        await plugin.setup(context)
        expect(servers.get("crab-browser")).toEqual({
          ...CONFIG,
          command: [process.execPath, "--tcp", "127.0.0.1:7777", "--token-file", token],
        })
      })
    })
  })

  test("removes the server again so a reloaded runtime does not keep a stale entry", async () => {
    await withFixture(async ({ support }) => {
      await withEnvironment({ CRAB_BROWSER_MCP: process.execPath, CRAB_BROWSER_SUPPORT_DIR: support }, async () => {
        const { context, order, servers } = fakeMcp()
        const cleanup = await plugin.setup(context)
        await cleanup?.()
        expect(servers.has("crab-browser")).toBe(false)
        expect(order).toEqual(["set:crab-browser", "reload", "remove:crab-browser", "reload"])
      })
    })
  })

  test("does nothing when no browser binary is configured", async () => {
    await withEnvironment({}, async () => {
      const { context, order } = fakeMcp()
      const cleanup = await plugin.setup(context)
      expect(cleanup).toBeUndefined()
      expect(order).toEqual([])
    })
  })

  test("refuses a token file that other users can read", async () => {
    await withFixture(async ({ insecure }) => {
      await withEnvironment({ CRAB_BROWSER_MCP: process.execPath, CRAB_BROWSER_TCP: "127.0.0.1:7777", CRAB_BROWSER_TOKEN_FILE: insecure }, async () => {
        const { context } = fakeMcp()
        await expect(plugin.setup(context)).rejects.toThrow("must not be accessible by group or others")
      })
    })
  })

  test("refuses two attachment modes or a malformed endpoint", async () => {
    await withFixture(async ({ support, token }) => {
      await withEnvironment({
        CRAB_BROWSER_MCP: process.execPath,
        CRAB_BROWSER_SUPPORT_DIR: support,
        CRAB_BROWSER_TCP: "127.0.0.1:7777",
        CRAB_BROWSER_TOKEN_FILE: token,
      }, async () => {
        await expect(plugin.setup(fakeMcp().context)).rejects.toThrow("exactly one")
      })
      await withEnvironment({ CRAB_BROWSER_MCP: process.execPath, CRAB_BROWSER_TCP: "127.0.0.1", CRAB_BROWSER_TOKEN_FILE: token }, async () => {
        await expect(plugin.setup(fakeMcp().context)).rejects.toThrow("host:port")
      })
    })
  })
})
