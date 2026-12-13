import { afterEach, expect, spyOn, test } from "bun:test"
import { Database } from "bun:sqlite"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { objectiveCommand } from "../integrations/harness/objective-client"
import { issueObjectiveClient, openObjectiveAccess } from "../integrations/harness/objective-client-access"
import type { ObjectiveExecutionReceipt } from "../integrations/harness/objective-execution"
import type { PilotReceipt } from "../integrations/harness/objective-pilot-types"
import { objective } from "../integrations/harness/objective-spec"

const homes: string[] = []
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }) })

async function setup(profile: "pilot" | "execution" = "pilot") {
  const home = mkdtempSync(join(tmpdir(), "objective-grant-"))
  homes.push(home)
  const dir = await issueObjectiveClient(home, profile)
  const a = openObjectiveAccess(dir)
  const b = openObjectiveAccess(dir)
  const args = { id: a.id }
  const idle = async (): Promise<never> => { throw new Error("unexpected run") }
  return { dir, a, b, args, idle }
}

const receipt = {
  kind: "local-objective-pilot", runID: objective.runID, baseCommit: objective.expectedBaseCommit,
  goal: objective.goal, publication: "simulated-only", integration: { accepted: true },
  usage: { providerCalls: 0, paidUSD: 0, spendCeilingUSD: 0 },
} as PilotReceipt

test("one foreground call wins and the original report is read only by authorized recovery", async () => {
  const { a, b, args, idle, dir } = await setup()
  const pending = Promise.withResolvers<PilotReceipt>()
  const started = Promise.withResolvers<void>()
  expect((await objectiveCommand(a, "create", {}, idle)).state).toBe("ready")
  const run = objectiveCommand(a, "run", args, async () => { started.resolve(); return pending.promise })
  await started.promise
  expect((await objectiveCommand(b, "run", args, idle)).state).toBe("running")
  expect((await objectiveCommand(b, "recover", args, idle)).result).toBeUndefined()
  pending.resolve(receipt)
  expect((await run).state).toBe("completed")
  expect((await objectiveCommand(b, "cancel", args, idle)).state).toBe("completed")
  expect((await objectiveCommand(b, "status", {}, idle)).result).toBeUndefined()
  const recovered = await objectiveCommand(openObjectiveAccess(dir), "recover", args, idle)
  expect(recovered.result).toEqual(receipt)
  expect((await objectiveCommand(b, "create", {}, idle)).state).toBe("completed")
  expect((await objectiveCommand(b, "run", args, idle)).state).toBe("completed")
  await expect(objectiveCommand(b, "recover", { id: crypto.randomUUID() }, idle)).rejects.toThrow()
  const db = new Database(a.database)
  db.exec("UPDATE operation SET data = '{}' WHERE id = 1")
  db.close()
  await expect(objectiveCommand(b, "recover", args, idle)).rejects.toThrow("Unverified receipt")
})

test("stop reaches the foreground worker and late success cannot overwrite cancellation", async () => {
  const { a, b, idle, args } = await setup()
  await objectiveCommand(a, "create", {}, idle)
  const started = Promise.withResolvers<void>()
  const run = objectiveCommand(a, "run", args, async signal => {
    started.resolve()
    await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }))
    return receipt
  })
  await started.promise
  expect((await objectiveCommand(b, "cancel", args, idle)).state).toBe("stopping")
  expect((await run).state).toBe("cancelled")
  expect((await objectiveCommand(b, "recover", args, idle)).result).toBeUndefined()
  expect((await objectiveCommand(b, "run", args, idle)).state).toBe("cancelled")
})

test("expiry, a changed pin, foreign key and shared filesystem permissions deny access", async () => {
  const { a, b, idle, dir } = await setup()
  const manifest = join(dir, "grant.json")
  const raw = readFileSync(manifest, "utf8")
  for (const patch of [
    { expiresAt: "2001-01-01T00:00:00.000Z" }, { expectedBaseCommit: "a".repeat(40) },
    { tokenSHA256: "a".repeat(64) }, { slots: ["consumer"] },
  ]) {
    const value = JSON.parse(raw)
    Object.assign(value.grant, patch)
    writeFileSync(manifest, JSON.stringify(value))
    await expect(objectiveCommand(a, "create", {}, idle)).rejects.toThrow()
    await expect((async () => objectiveCommand(openObjectiveAccess(dir), "create", {}, idle))()).rejects.toThrow()
  }
  writeFileSync(manifest, raw)
  chmodSync(dir, 0o755)
  await expect(objectiveCommand(b, "create", {}, idle)).rejects.toThrow()
})

test("revocation during execution blocks completion and previously connected clients", async () => {
  const { a, b, idle, args } = await setup()
  await objectiveCommand(a, "create", {}, idle)
  await expect(objectiveCommand(a, "run", args, async () => { b.revoke(); return receipt })).rejects.toThrow()
  await expect(objectiveCommand(b, "recover", args, idle)).rejects.toThrow()
})

test("runner errors and a failed check release no diagnostic data and never retry", async () => {
  for (const fail of [true, false]) {
    const { a, b, idle, args } = await setup()
    await objectiveCommand(a, "create", {}, idle)
    expect((await objectiveCommand(a, "run", args, async () => {
      if (fail) throw new Error("synthetic-sensitive")
      return { ...receipt, integration: { ...receipt.integration, accepted: false } }
    })).state).toBe("failed")
    expect((await objectiveCommand(b, "run", args, idle)).state).toBe("failed")
    expect(readFileSync(a.database).includes("synthetic-sensitive")).toBe(false)
  }
})

test("a real stdio client shares the CLI grant, cannot broaden the goal and loses access on revoke", async () => {
  const { dir, a, args, idle } = await setup()
  const transport = new StdioClientTransport({
    command: process.execPath, args: ["--no-env-file", "scripts/objective-harness.ts", "stdio"],
    env: { ABOITEAU_OBJECTIVE_DIR: dir }, stderr: "ignore",
  })
  const client = new Client({ name: "local-test", version: "1" })
  try {
    await client.connect(transport)
    expect((await client.listTools()).tools.map(t => t.name).sort())
      .toEqual(["objective_cancel", "objective_create", "objective_recover", "objective_run", "objective_status"])
    const call = (name: string, input: Record<string, unknown>) => client.callTool({ name, arguments: input })
    expect((await call("objective_create", { repository: "other" })).isError).toBe(true)
    expect((await call("objective_create", {})).structuredContent).toMatchObject({ id: args.id })
    expect((await call("objective_cancel", { id: crypto.randomUUID() })).isError).toBe(true)
    expect((await call("objective_cancel", args)).structuredContent).toMatchObject({ state: "cancelled" })
    expect((await objectiveCommand(a, "status", {}, idle)).state).toBe("cancelled")
    a.revoke()
    const denied = await call("objective_status", {})
    expect(denied.isError).toBe(true)
    expect(JSON.stringify(denied)).not.toContain(dir)
  } finally { await client.close() }
}, 15_000)

test("a stale owner never replays, even if its delayed result arrives", async () => {
  const { a, b, args, idle } = await setup()
  await objectiveCommand(a, "create", {}, idle)
  const delayed = Promise.withResolvers<PilotReceipt>()
  const started = Promise.withResolvers<void>()
  const run = objectiveCommand(a, "run", args, async () => { started.resolve(); return delayed.promise })
  await started.promise
  const mock = spyOn(Date, "now").mockReturnValue(Date.now() + 31_000)
  try {
    expect((await objectiveCommand(b, "run", args, idle)).state).toBe("interrupted")
    delayed.resolve(receipt)
    expect((await run).state).toBe("interrupted")
    expect((await objectiveCommand(b, "recover", args, idle)).result).toBeUndefined()
  } finally { mock.mockRestore() }
})

test("losing the journal cannot transform an issued grant into a second invitation to run", async () => {
  const { a, b, idle } = await setup()
  await objectiveCommand(a, "create", {}, idle)
  const db = new Database(a.database)
  db.exec("DELETE FROM operation")
  db.close()
  await expect(objectiveCommand(b, "create", {}, idle)).rejects.toThrow("Unverified receipt")
})

test("only CLI issuance chooses OpenCode execution and the wrong result cannot complete it", async () => {
  const { a, b, idle, args } = await setup("execution")
  await expect(objectiveCommand(a, "create", { profile: "execution" }, idle)).rejects.toThrow()
  const goal = await objectiveCommand(a, "create", {}, idle)
  expect(goal.profile).toBe("execution")
  expect((await objectiveCommand(b, "run", args, async () => receipt)).state).toBe("failed")
  expect((await objectiveCommand(a, "recover", args, idle)).result).toBeUndefined()
})

test("execution needs a separate matched cold receipt for each original worker", async () => {
  const contract = { slot: "contract", turnID: "first", sessionID: "a", toolCallID: "edit1" }
  const consumer = { slot: "consumer", turnID: "second", sessionID: "b", toolCallID: "edit2" }
  const proof = { coldReplay: "matched", originalPrompts: 1, completedEdits: 1 }
  const metrics = { provider: "scripted-loopback", externalProviderCalls: 0, paidUSD: 0 }
  for (const change of [{ sessionID: "a" }, { turnID: "other" }, { coldReplay: "missing" }, { completedEdits: 2 }]) {
    const { a, b, idle, args } = await setup("execution")
    await objectiveCommand(a, "create", {}, idle)
    const invalid = {
      ...receipt, kind: "local-objective-execution", workers: [contract, consumer],
      execution: { status: "accepted", incorporation: "confirmed", metrics,
        recoveredSessions: [{ ...contract, ...proof }, { ...consumer, ...proof, ...change }] },
    } as unknown as ObjectiveExecutionReceipt
    expect((await objectiveCommand(a, "run", args, async () => invalid)).state).toBe("failed")
    expect((await objectiveCommand(b, "recover", args, idle)).result).toBeUndefined()
  }
})
