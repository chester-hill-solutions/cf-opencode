/**
 * Client side of the standalone browser tunnel.
 *
 * The deployed harness container cannot share a filesystem with a browser host,
 * and Cloudflare Containers do not expose one container to another. When a
 * tunnel hostname is configured, the control server starts `cloudflared access
 * tcp` for it and points the browser attachment at the local port that command
 * opens on loopback.
 *
 * Two credentials are involved and neither is forwarded to the agent:
 * the Access service token stays in the control server's environment, and the
 * browser's bearer token is written to a `0600` file that only the attachment
 * names. The agent's shell tools inherit the environment, so an inline token
 * would leak with the first `env` call.
 */

import { chmodSync, writeFileSync } from "node:fs"
import { connect } from "node:net"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { BROWSER_TUNNEL_ENV } from "./browser-mcp"
import { printable } from "./printable"

export { BROWSER_TUNNEL_ENV }

export const DEFAULT_BROWSER_TUNNEL_PORT = 18_765
export const DEFAULT_BROWSER_TUNNEL_BINARY = "/usr/local/bin/cloudflared"
export const DEFAULT_BROWSER_TUNNEL_WAIT_MS = 15_000
const MIN_TOKEN_BYTES = 16

export type BrowserTunnelInput = Readonly<{
  hostname: string
  port?: number
  accessClientId?: string
  accessClientSecret?: string
  token: string
  binary?: string
  tokenFile?: string
}>

export type BrowserTunnelSpec = Readonly<{
  hostname: string
  port: number
  binary: string
  args: readonly string[]
  env: Readonly<Record<string, string>>
  tokenFile: string
  token: string
}>

type Environment = Record<string, string | undefined>

/**
 * Read the tunnel configuration, or nothing when no hostname is set.
 * A partial configuration throws: silently falling back to a direct
 * attachment would hide a deployment mistake.
 */
export function browserTunnelFromEnv(env: Environment): BrowserTunnelSpec | undefined {
  const hostname = env.CRAB_BROWSER_TUNNEL_HOSTNAME?.trim()
  if (!hostname) {
    if (env.CRAB_BROWSER_TCP_TOKEN || env.CRAB_BROWSER_ACCESS_CLIENT_ID || env.CRAB_BROWSER_ACCESS_CLIENT_SECRET) {
      throw new Error("CRAB_BROWSER_TUNNEL_HOSTNAME is required when tunnel credentials are set")
    }
    return
  }
  return browserTunnelSpec({
    hostname,
    port: env.CRAB_BROWSER_TUNNEL_PORT === undefined ? undefined : Number(env.CRAB_BROWSER_TUNNEL_PORT),
    accessClientId: env.CRAB_BROWSER_ACCESS_CLIENT_ID,
    accessClientSecret: env.CRAB_BROWSER_ACCESS_CLIENT_SECRET,
    token: env.CRAB_BROWSER_TCP_TOKEN ?? "",
  })
}

export function browserTunnelSpec(input: BrowserTunnelInput): BrowserTunnelSpec {
  const hostname = requireHostname(input.hostname)
  const port = requirePort(input.port ?? DEFAULT_BROWSER_TUNNEL_PORT)
  const token = requireToken(input.token)
  const access = requireAccess(input.accessClientId, input.accessClientSecret)
  return Object.freeze({
    hostname,
    port,
    binary: input.binary ?? DEFAULT_BROWSER_TUNNEL_BINARY,
    args: ["access", "tcp", "--hostname", hostname, "--url", `127.0.0.1:${port}`],
    env: Object.freeze(access),
    tokenFile: input.tokenFile ?? join(tmpdir(), "crab-browser-tcp.token"),
    token,
  })
}

/** Write the bearer token where the attachment expects it, and nowhere else. */
export function writeBrowserTunnelToken(spec: BrowserTunnelSpec): void {
  writeFileSync(spec.tokenFile, spec.token, { mode: 0o600 })
  chmodSync(spec.tokenFile, 0o600)
}

export type BrowserTunnel = Readonly<{
  spec: BrowserTunnelSpec
  stop(): void
}>

export type TunnelChild = Readonly<{ kill(): void }>

type TunnelDependencies = Readonly<{
  spawn: (spec: BrowserTunnelSpec) => TunnelChild
  waitMs?: number
  probe?: (port: number) => Promise<boolean>
}>

/**
 * Start the local proxy and wait until it accepts a connection.
 * A tunnel that never opens is removed again, so a retry starts clean.
 */
export async function startBrowserTunnel(
  spec: BrowserTunnelSpec,
  dependencies: TunnelDependencies,
): Promise<BrowserTunnel> {
  writeBrowserTunnelToken(spec)
  const child = dependencies.spawn(spec)
  const probe = dependencies.probe ?? probePort
  const ready = await waitForPort(spec.port, dependencies.waitMs ?? DEFAULT_BROWSER_TUNNEL_WAIT_MS, probe)
  if (!ready) {
    child.kill()
    throw new Error(`browser tunnel ${spec.hostname} did not open 127.0.0.1:${spec.port}`)
  }
  return Object.freeze({ spec, stop: () => child.kill() })
}

async function waitForPort(port: number, waitMs: number, probe: (port: number) => Promise<boolean>): Promise<boolean> {
  const deadline = Date.now() + waitMs
  return waitForPortInner(port, deadline, probe)
}

async function waitForPortInner(
  port: number,
  deadline: number,
  probe: (port: number) => Promise<boolean>,
): Promise<boolean> {
  if (Date.now() >= deadline) return false
  if (await probe(port)) return true
  await new Promise(resolve => setTimeout(resolve, 100))
  return waitForPortInner(port, deadline, probe)
}

function probePort(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port })
    const done = (open: boolean) => {
      socket.destroy()
      resolve(open)
    }
    socket.once("connect", () => done(true))
    socket.once("error", () => done(false))
  })
}

function requireHostname(value: string): string {
  if (!/^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/.test(value)) {
    throw new Error("browser tunnel hostname must be a DNS name without a scheme or port")
  }
  return value
}

function requirePort(value: number): number {
  if (!Number.isInteger(value) || value < 1024 || value > 65_535) {
    throw new Error("browser tunnel port must be an integer between 1024 and 65535")
  }
  return value
}

function requireToken(value: string): string {
  if (Buffer.byteLength(value, "utf8") < MIN_TOKEN_BYTES) {
    throw new Error(`browser TCP token must be at least ${MIN_TOKEN_BYTES} bytes`)
  }
  return value
}

function requireAccess(id: string | undefined, secret: string | undefined): Record<string, string> {
  if ((id === undefined) !== (secret === undefined)) {
    throw new Error("browser Access client id and secret must be set together")
  }
  if (id === undefined || secret === undefined) return {}
  for (const [name, value] of [["id", id], ["secret", secret]] as const) {
    if (!value || value.length > 512 || !printable(value) || value.includes("\n") || value.includes("\t")) {
      throw new Error(`browser Access client ${name} is invalid`)
    }
  }
  return { TUNNEL_SERVICE_TOKEN_ID: id, TUNNEL_SERVICE_TOKEN_SECRET: secret }
}
