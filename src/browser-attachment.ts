/**
 * Read-only attachment supervisor for an externally provisioned CrabScape
 * browser.
 *
 * Aboiteau does not run Chromium: an operator or host provisions one
 * `crab-headless` instance per conversation and exports the four attachment
 * values. This module validates that endpoint before OpenCode starts, waits for
 * its discovery record, and refuses to load a half-configured or stale browser.
 * Operators can require a managed attachment during startup.
 */

import { accessSync, constants, existsSync, lstatSync, readFileSync, realpathSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"

export const BROWSER_DISCOVERY_FILE = "rust-agent-headless.json"
export const BROWSER_PROTOCOL_VERSION = 1
export const BROWSER_SCOPE = "headless-agent-browser"
export const BROWSER_ENV = [
  "CRAB_BROWSER_MCP",
  "CRAB_BROWSER_SUPPORT_DIR",
  "CRAB_BROWSER_TCP",
  "CRAB_BROWSER_TOKEN_FILE",
] as const

export type BrowserMode = "headless" | "headed"
export type BrowserTransport = "support-dir" | "tcp"

type BrowserAttachmentBase = Readonly<{
  enabled: true
  required: boolean
  mode: BrowserMode
  mcp: string
}>

export type BrowserAttachmentConfig =
  | Readonly<BrowserAttachmentBase & { transport: "support-dir"; supportDir: string }>
  | Readonly<BrowserAttachmentBase & { transport: "tcp"; tcp: string; tokenFile: string }>

type BrowserEndpoint =
  | { transport: "support-dir"; supportDir: string }
  | { transport: "tcp"; tcp: string; tokenFile: string }

export type BrowserAttachmentDisabled = Readonly<{
  enabled: false
  reason: string
}>

export type BrowserAttachmentState = Readonly<{
  enabled: boolean
  ready: boolean
  mode?: BrowserMode
  transport?: BrowserTransport
  reason?: string
}>

export type BrowserDiscovery = Readonly<{
  protocolVersion: number
  scope: string
  socket: string
  pid: number
  profileId?: string
}>

type Environment = Record<string, string | undefined>

export function browserAttachmentConfig(env: Environment): BrowserAttachmentConfig | BrowserAttachmentDisabled {
  if (env.CRAB_BROWSER_ENABLED !== "1") return { enabled: false, reason: "disabled" }
  const mcp = requireMcp(env)
  if (!mcp && env.CRAB_BROWSER_REQUIRED === "1") throw new Error("CRAB_BROWSER_MCP is required")
  if (!mcp) return { enabled: false, reason: "CRAB_BROWSER_MCP is not set" }
  return {
    enabled: true,
    required: env.CRAB_BROWSER_REQUIRED === "1",
    mode: parseMode(env),
    mcp,
    ...parseEndpoint(env),
  }
}

/**
 * Build the OpenCode MCP command from the same validation. The plugin uses
 * this so there is one definition of a valid attachment, not two.
 */
export function browserMcpCommand(env: Environment): string[] | undefined {
  const mcp = requireMcp(env)
  if (!mcp) return
  const endpoint = parseEndpoint(env)
  return endpoint.transport === "support-dir"
    ? [mcp, "--support-dir", endpoint.supportDir]
    : [mcp, "--tcp", endpoint.tcp, "--token-file", endpoint.tokenFile]
}

/** Only the four attachment values cross into the OpenCode process. */
export function browserAttachmentEnv(config: BrowserAttachmentConfig): Record<string, string> {
  const env: Record<string, string> = { CRAB_BROWSER_MCP: config.mcp }
  if (config.transport === "support-dir") env.CRAB_BROWSER_SUPPORT_DIR = config.supportDir
  else {
    env.CRAB_BROWSER_TCP = config.tcp
    env.CRAB_BROWSER_TOKEN_FILE = config.tokenFile
  }
  return env
}

/** Clear stale attachment values before OpenCode starts. */
export function clearBrowserAttachmentEnv(env: Environment): void {
  for (const name of BROWSER_ENV) delete env[name]
}

/**
 * Read the browser's discovery record and prove its socket exists inside the
 * support directory. Throws with the reason so `/status` can report it.
 */
export function readBrowserDiscovery(supportDir: string): BrowserDiscovery {
  const root = resolve(supportDir)
  const record = discoveryRecord(join(root, BROWSER_DISCOVERY_FILE))
  requireProtocol(record)
  const pid = discoveryPid(record.pid)
  const socket = discoverySocket(root, record.socket, pid)
  return Object.freeze({
    protocolVersion: BROWSER_PROTOCOL_VERSION,
    scope: BROWSER_SCOPE,
    socket,
    pid,
    ...(typeof record.profile_id === "string" ? { profileId: record.profile_id } : {}),
  })
}

/** Wait for a fresh discovery record; a partially written file is retried. */
export function waitForBrowserDiscovery(
  supportDir: string,
  timeoutMs = 15_000,
  intervalMs = 100,
): Promise<BrowserDiscovery> {
  const deadline = Date.now() + Math.max(0, timeoutMs)
  const attempt = async (): Promise<BrowserDiscovery> => {
    try {
      return readBrowserDiscovery(supportDir)
    } catch (error) {
      if (Date.now() >= deadline) throw error
      await new Promise((done) => setTimeout(done, Math.max(10, intervalMs)))
      return attempt()
    }
  }
  return attempt()
}

function requireMcp(env: Environment): string | undefined {
  const mcp = env.CRAB_BROWSER_MCP?.trim()
  if (!mcp) return
  if (!isAbsolute(mcp)) throw new Error("CRAB_BROWSER_MCP must be an absolute path")
  requireExecutable(mcp, "CRAB_BROWSER_MCP")
  return mcp
}

function parseMode(env: Environment): BrowserMode {
  const value = env.CRAB_BROWSER_MODE?.trim() || "headless"
  if (value === "headless" || value === "headed") return value
  throw new Error("CRAB_BROWSER_MODE must be headless or headed")
}

function parseEndpoint(env: Environment): BrowserEndpoint {
  const supportDir = env.CRAB_BROWSER_SUPPORT_DIR?.trim()
  const tcp = env.CRAB_BROWSER_TCP?.trim()
  if (supportDir && tcp) throw new Error("Set exactly one of CRAB_BROWSER_SUPPORT_DIR or CRAB_BROWSER_TCP")
  if (supportDir) return parseSupportDir(supportDir)
  if (!tcp) throw new Error("Set exactly one of CRAB_BROWSER_SUPPORT_DIR or CRAB_BROWSER_TCP")
  return parseTcp(tcp, env)
}

function parseSupportDir(value: string): BrowserEndpoint {
  if (!isAbsolute(value)) throw new Error("CRAB_BROWSER_SUPPORT_DIR must be an absolute path")
  requireDirectory(value, "CRAB_BROWSER_SUPPORT_DIR")
  return { transport: "support-dir", supportDir: resolve(value) }
}

function parseTcp(tcp: string, env: Environment): BrowserEndpoint {
  requireHostPort(tcp, "CRAB_BROWSER_TCP")
  const tokenFile = env.CRAB_BROWSER_TOKEN_FILE?.trim()
  if (!tokenFile) throw new Error("CRAB_BROWSER_TOKEN_FILE is required with CRAB_BROWSER_TCP")
  if (!isAbsolute(tokenFile)) throw new Error("CRAB_BROWSER_TOKEN_FILE must be an absolute path")
  requireTokenFile(tokenFile)
  return { transport: "tcp", tcp, tokenFile: resolve(tokenFile) }
}

function discoveryRecord(path: string): Record<string, unknown> {
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch {
    throw new Error(`browser discovery is missing: ${path}`)
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new Error("browser discovery is not valid JSON")
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("browser discovery must be an object")
  }
  return value as Record<string, unknown>
}

function requireProtocol(record: Record<string, unknown>): void {
  if (record.protocol_version !== BROWSER_PROTOCOL_VERSION) {
    throw new Error("browser discovery protocol version is unsupported")
  }
  if (record.scope !== BROWSER_SCOPE) throw new Error("browser discovery scope is not headless-agent-browser")
}

// The browser container publishes its mount path. crab-mcp first tries the
// original path, so accept a remap only if that path is absent here.
function mountedSocket(root: string, value: string, pid: number): string {
  const tail = `run-${pid}/read.sock`
  if (value !== `/data/${tail}` || existsSync(value)) return resolve(value)
  return join(root, tail)
}

function insideSupport(root: string, path: string) {
  const inside = relative(root, path)
  if (!inside || inside.startsWith("..") || isAbsolute(inside)) {
    throw new Error("browser discovery socket is outside the support directory")
  }
}

function discoverySocket(root: string, value: unknown, pid: number): string {
  if (typeof value !== "string" || !isAbsolute(value)) {
    throw new Error("browser discovery socket must be an absolute path")
  }
  const socket = mountedSocket(root, value, pid)
  insideSupport(root, socket)
  let stat
  try {
    stat = lstatSync(socket)
  } catch {
    throw new Error("browser discovery socket does not exist")
  }
  if (!stat.isSocket() || stat.isSymbolicLink()) throw new Error("browser discovery socket is not a Unix socket")
  insideSupport(realpathSync(root), join(realpathSync(dirname(socket)), basename(socket)))
  return socket
}

function discoveryPid(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error("browser discovery pid is invalid")
  }
  return value
}

function requireStat(path: string, name: string) {
  try {
    return lstatSync(path)
  } catch {
    throw new Error(`${name} does not exist: ${path}`)
  }
}

function requireExecutable(path: string, name: string): void {
  const stat = requireStat(path, name)
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`${name} is not a regular file: ${path}`)
  try {
    accessSync(path, constants.X_OK)
  } catch {
    throw new Error(`${name} is not executable: ${path}`)
  }
}

function requireDirectory(path: string, name: string): void {
  const stat = requireStat(path, name)
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`${name} is not a directory: ${path}`)
}

function requireTokenFile(path: string): void {
  const stat = requireStat(path, "CRAB_BROWSER_TOKEN_FILE")
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("CRAB_BROWSER_TOKEN_FILE is not a regular file")
  if ((stat.mode & 0o077) !== 0) throw new Error("CRAB_BROWSER_TOKEN_FILE must not be accessible by group or others")
}

function requireHostPort(value: string, name: string): void {
  const separator = value.lastIndexOf(":")
  const port = separator > 0 ? Number(value.slice(separator + 1)) : Number.NaN
  if (separator <= 0 || !Number.isInteger(port) || port < 1 || port > 65_535 || /\s/.test(value)) {
    throw new Error(`${name} must be host:port`)
  }
}
