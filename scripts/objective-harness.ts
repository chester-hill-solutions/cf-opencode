import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { issueObjectiveClient, openObjectiveAccess, profiles, type ObjectiveAccess } from "../integrations/harness/objective-client-access"
import { commandSchema, commands, objectiveCommand, type Command } from "../integrations/harness/objective-client"
import { runObjectivePilot } from "./objective-pilot"

const denied = "Local objective unavailable. Check the private grant, command and objective ID."

const help = `bun --no-env-file scripts/objective-harness.ts COMMAND
  init [pilot|execution]   Print a new private grant directory for one zero-budget goal.
                           Set ABOITEAU_OBJECTIVE_DIR to that path before continuing.
                           pilot uses fixture edits. execution uses local OpenCode and a scripted provider.
  create                   Inspect the approved goal and get its ID without running it.
  run ID                   Run the approved profile once in the foreground.
  status                   Show progress and the next action.
  recover ID               Get the original status and any completed receipt.
  receipt ID               Export a completed receipt alone.
  cancel ID                Request a stop from this or another authorized client.
  stdio                    Serve this grant over stdio MCP.
  revoke                   End access for all clients on this grant.
`

function runner(access: ObjectiveAccess) {
  if (access.profile === "pilot") return runObjectivePilot
  return async (signal: AbortSignal) => {
    const { runObjectiveExecution } = await import("./objective-execution")
    return runObjectiveExecution(signal)
  }
}

async function serve(access: ObjectiveAccess) {
  const server = new McpServer({ name: "aboiteau-local-objective", version: "1.0.0" })
  for (const command of Object.keys(commands) as Command[]) {
    const readOnlyHint = command === "status" || command === "recover"
    server.registerTool("objective_" + command, {
      description: commands[command], inputSchema: commandSchema(command),
      annotations: { readOnlyHint, destructiveHint: command === "cancel", idempotentHint: true, openWorldHint: false },
    }, async input => {
      try {
        const result = await objectiveCommand(access, command, input, runner(access))
        return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result }
      } catch {
        return { isError: true, content: [{ type: "text", text: denied }] }
      }
    })
  }
  await server.connect(new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: 65_536 }))
}

async function main([name, ...args]: string[]) {
  if (name === "init" && args.length <= 1) {
    const profile = profiles.parse(args[0] ?? "pilot")
    process.stdout.write(await issueObjectiveClient(undefined, profile) + "\n")
    return
  }
  const access = openObjectiveAccess(Bun.env.ABOITEAU_OBJECTIVE_DIR ?? "")
  if (name === "stdio" && !args.length) return serve(access)
  if (name === "revoke" && !args.length) {
    access.revoke()
    return
  }
  await request(access, name, args)
}

async function request(access: ObjectiveAccess, name: string | undefined, args: string[]) {
  const command = name === "receipt" ? "recover" : name
  if (!command || !Object.hasOwn(commands, command) || args.length > 1) throw new Error(denied)
  const result = await objectiveCommand(access, command as Command, args.length ? { id: args[0] } : {}, runner(access))
  if (name === "receipt" && !result.result) throw new Error(denied)
  process.stdout.write(JSON.stringify(name === "receipt" ? result.result : result) + "\n")
  if (["failed", "interrupted"].includes(result.state)) process.exitCode = 1
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  if (!args.length || args[0] === "--help") process.stdout.write(help)
  else main(args).catch(() => {
    process.stderr.write(denied + "\nSee integrations/harness/objective-client.md for local setup and commands.\n")
    process.exitCode = 1
  })
}
