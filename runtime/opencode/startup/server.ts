import { Plugin } from "@opencode/plugin"
import { startupBrief } from "./brief.ts"

/** Recompute from the current model request. A steer or compaction can remove
 * the original metadata, so never search older turns for a previous grant. */
export default Plugin.define({
  id: "aboiteau-startup",
  async setup(ctx) {
    await ctx.session.hook("context", request => {
      const latest = [...request.messages].reverse().find(message => message.role === "user")
      const text = startupBrief(latest?.metadata?.aboiteau, request.tools, name => Boolean(Bun.which(name)))
      request.system.push({ type: "text", text })
    })
  },
})
