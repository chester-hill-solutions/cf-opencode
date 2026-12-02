import { Plugin } from "@opencode/plugin"
import { browserMcpCommand } from "../../../src/browser-attachment.ts"

/**
 * Attaches an instance-specific CrabScape browser to the running OpenCode
 * server, after boot, through the MCP server registry.
 *
 * `crab-mcp` is the bridge to the browser endpoint; OpenCode owns that process
 * for this conversation and this plugin removes the entry again on unload.
 * The browser itself lives outside the harness image, so the 600 MB image
 * guard is unchanged. Budget roughly 1 GiB per idle conversation for the
 * browser; headed mode adds the window and Xvfb, not a second Chromium.
 * A support-directory attachment also requires the browser and `crab-mcp` to
 * share one numeric uid.
 *
 * `src/browser-attachment.ts` owns validation so the control-plane supervisor
 * and this plugin cannot disagree about a valid endpoint.
 */

const SERVER = "crab-browser"
const TIMEOUT = { startup: 15_000, execution: 120_000 }

export default Plugin.define({
  id: "aboiteau-crab-browser",
  async setup(ctx) {
    const command = browserMcpCommand(process.env)
    if (!command) return
    await ctx.mcp.transform(mcp => mcp.set(SERVER, { type: "local", command, timeout: TIMEOUT }))
    await ctx.mcp.reload()
    return async () => {
      await ctx.mcp.transform(mcp => mcp.remove(SERVER))
      await ctx.mcp.reload()
    }
  },
})
