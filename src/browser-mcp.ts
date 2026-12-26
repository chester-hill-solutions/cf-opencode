/**
 * Contract for attaching an external CrabScape browser to a conversation's
 * OpenCode server.
 *
 * The browser is not part of the harness image and not a Worker binding: an
 * operator provisions one crab-headless instance per conversation and exports
 * the four values below. Headless is the default; `--headed` runs the same
 * service on Xvfb. Support-directory attachment requires the browser and
 * `crab-mcp` to share one numeric uid; use the authenticated TCP bridge when
 * there is no shared filesystem. The `crab-browser` plugin turns them into a
 * local MCP server entry at runtime, and `crab-mcp` connects to that instance.
 *
 * This module is pure so both the Worker-side control server and the container
 * runtime can import it; the runtime plugin validates paths and permissions.
 */

import { attachment } from "./blood/api-browser-attachment.js"

export const BROWSER_MCP_ENV = [
  "CRAB_BROWSER_MCP",
  "CRAB_BROWSER_SUPPORT_DIR",
  "CRAB_BROWSER_TCP",
  "CRAB_BROWSER_TOKEN_FILE",
] as const

/**
 * Inputs for the `cloudflared access tcp` client the control server starts
 * when the browser is reached through a tunnel instead of a shared directory.
 * The control server turns them into the four attachment values above.
 */
export const BROWSER_TUNNEL_ENV = [
  "CRAB_BROWSER_TUNNEL_HOSTNAME",
  "CRAB_BROWSER_TUNNEL_PORT",
  "CRAB_BROWSER_ACCESS_CLIENT_ID",
  "CRAB_BROWSER_ACCESS_CLIENT_SECRET",
  "CRAB_BROWSER_TCP_TOKEN",
] as const

/** Everything the container must receive to attach a browser; unset names are absent. */
export const BROWSER_CONTAINER_ENV = [
  "CRAB_BROWSER_ENABLED",
  "CRAB_BROWSER_REQUIRED",
  "CRAB_BROWSER_MODE",
  ...BROWSER_MCP_ENV,
  ...BROWSER_TUNNEL_ENV,
] as const

export type BrowserContainerSource = Partial<Record<(typeof BROWSER_CONTAINER_ENV)[number], string | undefined>>

export type BrowserMcpEnvironment = Record<string, string | undefined>

/** A configured binary is enough to load the plugin; the plugin then validates the mode. */
export function browserMcpConfigured(env: BrowserMcpEnvironment): boolean {
  return attachment.configured(env.CRAB_BROWSER_MCP?.length ?? 0)
}

function projectBrowserEnvironment(source: BrowserMcpEnvironment, container: boolean): Record<string, string> {
  const scope = attachment.environmentScope(source.CRAB_BROWSER_ENABLED === "1", container)
  const env: Record<string, string> = {}
  if (!scope) return env
  for (const name of scope === 1 ? BROWSER_MCP_ENV : BROWSER_CONTAINER_ENV) {
    const value = source[name]
    if (value !== undefined && value !== "") env[name] = value
  }
  if (attachment.environmentDefault(scope, Boolean(env.CRAB_BROWSER_TUNNEL_HOSTNAME), Boolean(env.CRAB_BROWSER_MCP))) {
    env.CRAB_BROWSER_MCP = attachment.plans.defaultMcp
  }
  return env
}

/**
 * Start the container with the browser configuration it needs, and nothing
 * else. The tunnel values are inputs for the control server; it replaces them
 * with the derived attachment values before OpenCode starts.
 */
export function browserContainerEnvironment(source: BrowserContainerSource): Record<string, string> {
  return projectBrowserEnvironment(source, true)
}

/**
 * Only the four attachment paths cross the OpenCode environment allowlist.
 * The bearer token is never forwarded inline: the agent's shell tools inherit
 * this environment, so the token stays in a `0600` file.
 */
export function browserMcpEnvironment(source: BrowserMcpEnvironment): Record<string, string> {
  return projectBrowserEnvironment(source, false)
}
