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
import { tunnel } from "./blood/api-browser-tunnel.js"

const { plan } = tunnel

export { BROWSER_TUNNEL_ENV }

export const DEFAULT_BROWSER_TUNNEL_PORT = plan.port
export const DEFAULT_BROWSER_TUNNEL_BINARY = plan.binary
export const DEFAULT_BROWSER_TUNNEL_WAIT_MS = plan.wait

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
  const credentials = !hostname && Boolean(
    env.CRAB_BROWSER_TCP_TOKEN || env.CRAB_BROWSER_ACCESS_CLIENT_ID || env.CRAB_BROWSER_ACCESS_CLIENT_SECRET,
  )
  switch (tunnel.environment(Boolean(hostname), credentials)) {
    case "missing":
      throw new Error("CRAB_BROWSER_TUNNEL_HOSTNAME is required when tunnel credentials are set")
    case "disabled": return
  }
  return browserTunnelSpec({
    hostname: hostname ?? "",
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
    args: [...plan.command, hostname, plan.url, `${plan.loopback}:${port}`],
    env: Object.freeze(access),
    tokenFile: input.tokenFile ?? join(tmpdir(), plan.file),
    token,
  })
}

/** Write the bearer token where the attachment expects it, and nowhere else. */
export function writeBrowserTunnelToken(spec: BrowserTunnelSpec): void {
  for (const action of plan.token) {
    if (action === "write") writeFileSync(spec.tokenFile, spec.token, { mode: plan.mode })
    else chmodSync(spec.tokenFile, plan.mode)
  }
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
  const start = { token: () => writeBrowserTunnelToken(spec), spawn: () => dependencies.spawn(spec) }
  start[plan.start[0]]()
  const child = start[plan.start[1]]()
  const probe = dependencies.probe ?? probePort
  const ready = await waitForPort(spec.port, dependencies.waitMs ?? DEFAULT_BROWSER_TUNNEL_WAIT_MS, probe)
  if (!ready) {
    const timeout = {
      kill: () => child.kill(),
      reject(): never {
        throw new Error(`browser tunnel ${spec.hostname} did not open ${plan.loopback}:${spec.port}`)
      },
    }
    timeout[plan.timeout[0]]()
    return timeout[plan.timeout[1]]()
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
  if (!tunnel.retry(Date.now(), deadline)) return false
  if (await probe(port)) return true
  await new Promise(resolve => setTimeout(resolve, plan.delay))
  return waitForPortInner(port, deadline, probe)
}

function probePort(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: plan.loopback, port })
    const done = (open: boolean) => {
      socket.destroy()
      resolve(open)
    }
    socket.once("connect", () => done(true))
    socket.once("error", () => done(false))
  })
}

function requireHostname(value: string): string {
  if (!tunnel.hostname(value)) {
    throw new Error("browser tunnel hostname must be a DNS name without a scheme or port")
  }
  return value
}

function requirePort(value: number): number {
  if (!tunnel.port(value)) {
    throw new Error("browser tunnel port must be an integer between 1024 and 65535")
  }
  return value
}

function requireToken(value: string): string {
  if (!tunnel.token(Buffer.byteLength(value, "utf8"))) {
    throw new Error("browser TCP token must be at least 16 bytes")
  }
  return value
}

function requireAccess(id: string | undefined, secret: string | undefined): Record<string, string> {
  const action = tunnel.access(id, secret)
  if (action === "partial") throw new Error("browser Access client id and secret must be set together")
  if (action === "id" || action === "secret") throw new Error(`browser Access client ${action} is invalid`)
  if (action === "none" || id === undefined || secret === undefined) return {}
  return { TUNNEL_SERVICE_TOKEN_ID: id, TUNNEL_SERVICE_TOKEN_SECRET: secret }
}
