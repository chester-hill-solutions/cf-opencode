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

export const BROWSER_MCP_ENV = [
  "CRAB_BROWSER_MCP",
  "CRAB_BROWSER_SUPPORT_DIR",
  "CRAB_BROWSER_TCP",
  "CRAB_BROWSER_TOKEN_FILE",
] as const

export type BrowserMcpEnvironment = Record<string, string | undefined>

/** A configured binary is enough to load the plugin; the plugin then validates the mode. */
export function browserMcpConfigured(env: BrowserMcpEnvironment): boolean {
  return (env.CRAB_BROWSER_MCP?.length ?? 0) > 0
}

/**
 * Only the four attachment paths cross the OpenCode environment allowlist.
 * The bearer token is never forwarded inline: the agent's shell tools inherit
 * this environment, so the token stays in a `0600` file.
 */
export function browserMcpEnvironment(source: BrowserMcpEnvironment): Record<string, string> {
  const env: Record<string, string> = {}
  for (const name of BROWSER_MCP_ENV) {
    const value = source[name]
    if (value !== undefined && value !== "") env[name] = value
  }
  return env
}
