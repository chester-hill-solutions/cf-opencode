/** Real local foreground run over stdio. Never reuse the operator's grant directory or credentials. */
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { objective } from "../integrations/harness/objective-spec"
import { openObjective } from "../web/objective/receipt"

const home = await mkdtemp(join(tmpdir(), "objective-owner-"))
const args = ["--no-env-file", "scripts/objective-harness.ts"]
const env = { HOME: home, PATH: process.env.PATH ?? "", ABOITEAU_OBJECTIVE_DIR: "" }

async function cli(...extra: string[]) {
  const p = Bun.spawn([process.execPath, ...args, ...extra], { env, stdin: "ignore", stdout: "pipe", stderr: "ignore" })
  const output = await new Response(p.stdout).text()
  assert.equal(await p.exited, 0)
  return output.trim()
}

async function connect() {
  const client = new Client({ name: "synthetic-owner", version: "1" })
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [...args, "stdio"], env, stderr: "ignore" }))
  return client
}

async function run() {
  const profile = process.argv[2] ?? "pilot"
  env.ABOITEAU_OBJECTIVE_DIR = await cli("init", profile)
  assert(env.ABOITEAU_OBJECTIVE_DIR.startsWith(home + "/"))
  const { id, goal } = JSON.parse(await cli("create"))
  assert.equal(goal, objective.goal)
  const first = await connect()
  try {
    const result = await first.callTool({ name: "objective_run", arguments: { id } }, undefined, { timeout: 240_000 })
    assert.equal(result.isError, undefined)
    assert.equal(JSON.parse(JSON.stringify(result.structuredContent)).state, "completed")
  } finally { await first.close() }

  const next = await connect()
  try {
    const recovered = await next.callTool({ name: "objective_recover", arguments: { id } })
    const raw = JSON.stringify(recovered.structuredContent)
    const token = await readFile(join(env.ABOITEAU_OBJECTIVE_DIR, "client.token"), "utf8")
    assert(!raw.includes(token) && !raw.includes(env.ABOITEAU_OBJECTIVE_DIR))
    const { review } = await openObjective(JSON.parse(raw))
    assert.deepEqual(review?.problems, [])
    const { result } = JSON.parse(raw)
    assert.deepEqual(result, JSON.parse(await cli("receipt", id)))
    assert.equal(result.kind, "local-objective-" + profile)
    assert.equal(result.integration.accepted, true)
    assert.equal(result.recovered.turnID, result.workers[0].turnID)
    assert.equal(result.usage.providerCalls, 0)
    await cli("revoke")
    assert.equal((await next.callTool({ name: "objective_status", arguments: {} })).isError, true)
    console.log("Two stdio clients and the CLI recovered the same checked tree. Access was revoked.")
  } finally { await next.close() }
}

try { await run() }
finally { await rm(home, { recursive: true, force: true }) }
