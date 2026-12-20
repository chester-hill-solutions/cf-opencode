import { Plugin } from "@opencode/plugin"
import { Schema } from "effect"
import { REPOSITORY_INSPECTION, REPOSITORY_INSPECTION_OPERATIONS, repositoryInspectionPath } from "../../../src/repository-inspection.ts"
import { inspectRepository, runApprovedTool } from "./files.ts"

export default Plugin.define({
  id: "aboiteau-repository-inspection",
  async setup(ctx) {
    if (ctx.location.directory !== "/workspace") return
    await ctx.tool.transform(tools => {
      for (const shell of tools.list().filter(tool => tool.name === "shell")) {
        tools.update(shell.id, tool => { tool.description += " In an Aboiteau checkout, use repository_inspect for file reads, directory listings and literal search." })
      }
      tools.add({
        name: "repository_inspect",
        description: "Read a text file, list a directory, or find literal text in a directory within the bound checkout. Prefer this structured tool for routine inspection. Its approvals can be scoped to the current turn.",
        options: { codemode: false },
        input: Schema.Struct({
          operation: Schema.Literals(REPOSITORY_INSPECTION_OPERATIONS), path: Schema.optionalKey(Schema.String),
          query: Schema.optionalKey(Schema.String), offset: Schema.optionalKey(Schema.Int),
        }),
        output: Schema.Struct({ text: Schema.String }),
        execute: async (input, context) => {
          const path = repositoryInspectionPath(input.path ?? ".")
          if (!path) throw new Error("Choose a relative checkout path.")
          const signal = context.signal
          const text = await runApprovedTool(signal, () => ctx.permission.assert({ action: REPOSITORY_INSPECTION, resources: [path], save: [],
            metadata: { operation: input.operation }, sessionID: context.sessionID, agent: context.agent,
            source: { type: "tool", messageID: context.messageID, id: context.id },
          }), () => inspectRepository(ctx.location.directory, { ...input, path },
            AbortSignal.any([signal, AbortSignal.timeout(10_000)])))
          return { output: { text }, content: text }
        },
      })
    })
  },
})
