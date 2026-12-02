import { Plugin } from "@opencode/plugin"
import { accessSync, constants, statSync } from "node:fs"
import { isAbsolute } from "node:path"
import type { BrowserMcpEnvironment } from "../../../src/browser-mcp.ts"

/**
 * Attaches an instance-specific CrabScape browser to the running OpenCode
 * server, after boot, through the MCP server registry.
 *
 * `crab-mcp` is the bridge to the browser endpoint; OpenCode owns that process
 * for this conversation and this plugin removes the entry again on unload.
 * The browser itself lives outside the harness container, so the 600 MB image
 * guard and the per-conversation memory shape are unchanged.
 */

const SERVER = "crab-browser"
const TIMEOUT = { startup: 15_000, execution: 120_000 }

export default Plugin.define({
  id: "aboiteau-crab-browser",
  async setup(ctx) {
    const command = browserCommand(process.env)
    if (!command) return
    await ctx.mcp.transform(mcp => mcp.set(SERVER, { type: "local", command, timeout: TIMEOUT }))
    await ctx.mcp.reload()
    return async () => {
      await ctx.mcp.transform(mcp => mcp.remove(SERVER))
      await ctx.mcp.reload()
    }
  },
})

function browserCommand(env: BrowserMcpEnvironment): string[] | undefined {
  const binary = env.CRAB_BROWSER_MCP
  if (!binary) return undefined
  const executable = absolutePath(env, "CRAB_BROWSER_MCP")
  requireExecutable(executable, "CRAB_BROWSER_MCP")

  const support = env.CRAB_BROWSER_SUPPORT_DIR
  const tcp = env.CRAB_BROWSER_TCP
  if (support && tcp) throw new Error("Set either CRAB_BROWSER_SUPPORT_DIR or CRAB_BROWSER_TCP, not both.")
  if (tcp) return tcpCommand(env, executable, tcp)
  if (support) {
    const directory = absolutePath(env, "CRAB_BROWSER_SUPPORT_DIR")
    if (!requireFile(directory, "CRAB_BROWSER_SUPPORT_DIR").isDirectory()) {
      throw new Error(`CRAB_BROWSER_SUPPORT_DIR is not a directory: ${directory}`)
    }
    return [executable, "--support-dir", directory]
  }
  throw new Error("CRAB_BROWSER_MCP needs CRAB_BROWSER_SUPPORT_DIR or CRAB_BROWSER_TCP.")
}

function tcpCommand(env: BrowserMcpEnvironment, executable: string, endpoint: string): string[] {
  requireHostPort(endpoint)
  const token = absolutePath(env, "CRAB_BROWSER_TOKEN_FILE")
  const stats = requireFile(token, "CRAB_BROWSER_TOKEN_FILE")
  if (!stats.isFile()) throw new Error(`CRAB_BROWSER_TOKEN_FILE is not a file: ${token}`)
  if ((stats.mode & 0o077) !== 0) {
    throw new Error("CRAB_BROWSER_TOKEN_FILE must not be accessible by group or others.")
  }
  return [executable, "--tcp", endpoint, "--token-file", token]
}

function absolutePath(env: BrowserMcpEnvironment, name: string): string {
  const value = env[name]
  if (!value || !isAbsolute(value)) throw new Error(`${name} must be an absolute path.`)
  return value
}

function requireFile(path: string, name: string) {
  try {
    return statSync(path)
  } catch {
    throw new Error(`${name} does not exist: ${path}`)
  }
}

function requireExecutable(path: string, name: string): void {
  if (!requireFile(path, name).isFile()) throw new Error(`${name} is not a file: ${path}`)
  try {
    accessSync(path, constants.X_OK)
  } catch {
    throw new Error(`${name} is not executable: ${path}`)
  }
}

function requireHostPort(value: string): void {
  const separator = value.lastIndexOf(":")
  const port = separator > 0 ? Number(value.slice(separator + 1)) : Number.NaN
  if (separator <= 0 || !Number.isInteger(port) || port < 1 || port > 65_535 || /\s/.test(value)) {
    throw new Error(`CRAB_BROWSER_TCP must be host:port, got ${JSON.stringify(value)}.`)
  }
}
