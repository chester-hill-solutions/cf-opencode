import { expect, spyOn, test } from "bun:test"
import { graphs } from "../../../scripts/portability/packages"
import { checkLog, preflight } from "./event-contract.mjs"

test("the verifier rejects a mismatched SDK before allocating or launching the server", async () => {
  const graph = graphs.find(row => row.root === "bench/hybrid/harness")
  if (!graph) throw new Error("missing SDK graph")
  const original = graph.allowed["@opencode/sdk"]
  const argv = process.argv
  const verifier = "./portable-opencode-verify.mjs"
  const launch = spyOn(Bun, "spawn").mockImplementation(() => { throw new Error("unexpected process launch") })
  try {
    graph.allowed["@opencode/sdk"] = "2.4.3"
    process.argv = [process.execPath, "portable-opencode-verify.mjs", "--event-contract"]
    await expect(import(verifier)).rejects.toThrow(/@opencode\/sdk expected 2\.4\.2, found 2\.4\.3/)
    expect(launch).not.toHaveBeenCalled()
  } finally {
    launch.mockRestore()
    process.argv = argv
    graph.allowed["@opencode/sdk"] = original
  }
  expect(preflight()).toMatchObject({ "bench/hybrid/harness": { "@opencode/sdk": "2.4.2" } })
})

test("pinned native stream replay is distinct from the blocked late approval", () => {
  const run = Bun.spawnSync([process.execPath, "--no-env-file", "--no-install",
    "bench/hybrid/standalone/portable-opencode-verify.mjs", "--event-contract"], { timeout: 150_000 })
  expect(run.exitCode, run.stderr.toString()).toBe(0)
  const receipt = JSON.parse(run.stdout.toString())
  const { replay, cancellation, approval } = receipt.native
  expect(receipt.platform.os).toBe(process.platform)
  expect(receipt.platform.arch).toBe(process.arch)
  expect(receipt.launchMode).toBe("direct host process")
  expect(receipt.linuxImage.status).toBe("not-run")
  expect(receipt.compatibility).toBe("blocked")
  expect(replay.providerAcceptances).toBe(1)
  expect(replay.usage[0].assistantMessageID).toBe(replay.messageIDs[1])
  expect(approval.usage).toHaveLength(2)
  expect(cancellation.compatibility).toBe("blocked")
  expect(cancellation.lateCallback).toBe(true)
  expect(cancellation.sequence.at(-1).type).toBe("session.execution.interrupted")

  // Rebuild only the public envelope, never prompt content or tool arguments.
  type Envelope = { seq: number; type: string; version: number; eventID: string; assistantMessageID?: string }
  const rows = replay.sequence.map(({ seq, type, version, eventID, assistantMessageID }: Envelope) => ({
    type, id: eventID, durable: { aggregateID: replay.sessionID, seq, version },
    data: { sessionID: replay.sessionID, inboxID: replay.id, assistantMessageID },
  }))
  const sync = { type: "log.synced", aggregateID: replay.sessionID, seq: rows.length }
  expect(checkLog([...rows, sync], replay)).toEqual(replay.sequence)
  expect(() => checkLog(rows, replay)).toThrow("missing event")
  expect(() => checkLog([...rows, { ...sync, seq: sync.seq + 1 }], replay)).toThrow()
  rows[replay.cursor].durable.aggregateID = "foreign"
  expect(() => checkLog([...rows, sync], replay)).toThrow()
  console.log(JSON.stringify({
    platform: receipt.platform, launch: receipt.launch, mode: receipt.launchMode, linuxImage: receipt.linuxImage.status,
    cursor: replay.cursor, terminal: replay.sequence.at(-1).seq, providerAcceptances: replay.providerAcceptances,
    observationWindow: replay.observationWindow, cancellation: cancellation.compatibility, lateCallback: cancellation.lateCallback,
  }))
}, 160_000)
