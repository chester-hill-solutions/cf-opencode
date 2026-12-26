import { Plugin } from "@opencode/plugin"
import { soloInstructions, startupBrief } from "./brief.ts"

/** Recompute from the current model request. A steer or compaction can remove
 * the original metadata, so never search older turns for a previous grant. */
export default Plugin.define({
  id: "aboiteau-startup",
  async setup(ctx) {
    // Omit the native background tool in both direct and full Code Mode.
    // Host permissions and the zero child-depth limit apply independently.
    await ctx.tool.transform(tools => {
      tools.remove("subagent")
      // A prompt targeting a sibling session skips OpenCode's child-depth
      // check. Keep the scheduler and same-session timers available.
      for (const entry of tools.list()) {
        if (entry.options?.namespace !== "automation" || entry.name !== "create") continue
        tools.update(entry.id, tool => {
          const execute = tool.execute
          tool.execute = async (input, context) => {
            const action = input?.action
            if (action?.type === "prompt" && action.to !== undefined && action.to?.session !== context.sessionID) {
              throw new Error("Schedule prompts only in this session. Omit the target.")
            }
            return execute(input, context)
          }
        })
      }
    })
    await ctx.session.hook("compaction", soloInstructions)
    await ctx.session.hook("generate", soloInstructions)
    await ctx.session.hook("context", request => {
      soloInstructions(request)
      const latest = [...request.messages].reverse().find(message => message.role === "user")
      const text = startupBrief(latest?.metadata?.aboiteau, request.tools, name => Boolean(Bun.which(name)))
      request.system.push({ type: "text", text })
    })
  },
})
