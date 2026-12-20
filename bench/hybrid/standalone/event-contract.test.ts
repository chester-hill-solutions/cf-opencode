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
    graph.allowed["@opencode/sdk"] = "2.6.5"
    process.argv = [process.execPath, "portable-opencode-verify.mjs", "--event-contract"]
    await expect(import(verifier)).rejects.toThrow(/@opencode\/sdk expected 2\.6\.4, found 2\.6\.5/)
    const lightLaunch = spyOn(Bun, "spawnSync").mockImplementation(() => { throw new Error("unexpected light launch") })
    try {
      expect(lightReplay).toThrow(/@opencode\/sdk expected 2\.6\.4, found 2\.6\.5/)
      expect(lightLaunch).not.toHaveBeenCalled()
    } finally {
      lightLaunch.mockRestore()
    }
    expect(launch).not.toHaveBeenCalled()
  } finally {
    launch.mockRestore()
    process.argv = argv
    graph.allowed["@opencode/sdk"] = original
  }
  expect(preflight()).toMatchObject({
    "bench/hybrid/harness": { "@opencode/sdk": "2.6.4" },
    "runtime/opencode": { "@opencode/sdk": "2.6.4" },
  })
})

test("pinned native stream replay is distinct from the blocked late approval", () => {
  const run = Bun.spawnSync([process.execPath, "--no-env-file", "--no-install",
    "bench/hybrid/standalone/portable-opencode-verify.mjs", "--event-contract"], { timeout: 150_000 })
  expect(run.exitCode, run.stderr.toString()).toBe(0)
  const receipt = JSON.parse(run.stdout.toString())
  const { replay, cancellation, approval, denial, controlled, guarded } = receipt.native
  expect(receipt.platform.os).toBe(process.platform)
  expect(receipt.platform.arch).toBe(process.arch)
  expect(receipt.launchMode).toBe("direct host process")
  expect(receipt.linuxImage.status).toBe("not-run")
  expect(receipt.compatibility).toBe("blocked")
  expect(replay.providerAcceptances).toBe(1)
  expect(replay.usage[0].assistantMessageID).toBe(replay.messageIDs[1])
  expect(approval.usage).toHaveLength(2)
  expect(approval.actions).toEqual(["accepted", "approved", "continuation"])
  expect(approval.effects).toBe(1)
  expect(approval.wait).toEqual({ types: ["permission.asked", "permission.replied"], cursor: null })
  expect(approval.cursor).toBe(10)
  expect(approval.sequence[approval.cursor].type).toBe("session.tool.success")
  expect(cancellation.actions).toEqual(["accepted", "approved"])
  expect(cancellation.effects).toBe(1)
  expect(denial.actions).toEqual(["accepted"])
  expect(denial.effects).toBe(0)
  expect(denial.sequence.at(-1).type).toBe("session.execution.interrupted")
  expect(cancellation.compatibility).toBe("blocked")
  expect(cancellation.lateCallback).toBe(true)
  expect(cancellation.sequence.at(-1).type).toBe("session.execution.interrupted")

  const controlledEffects = controlled.map((proof: { effects: number }) => proof.effects)
  expect(controlledEffects).toEqual([1, 0, 0])
  expect(controlled[0].actions).toEqual(["accepted", "approved", "continuation"])
  expect(controlled[1]).toMatchObject({ decision: "once", status: 409, actions: ["accepted"] })
  expect(controlled[2]).toMatchObject({ decision: "reject", status: 200, actions: ["accepted"] })
  for (const proof of controlled.slice(1)) expect(proof.sequence.at(-1).type).toBe("session.execution.interrupted")

  const guardedEffects = guarded.map((proof: { effects: number }) => proof.effects)
  expect(guardedEffects).toEqual([1, 0, 0])
  expect(guarded[0].actions).toEqual(["accepted", "approved", "continuation"])
  expect(guarded[1]).toMatchObject({ callbackDenied: true, actions: ["accepted", "guard-denied"] })
  expect(guarded[2].actions).toEqual(["accepted"])
  for (const proof of guarded.slice(1)) {
    expect(proof.sequence.at(-1).type).toBe("session.execution.interrupted")
    expect(proof.actions).not.toContain("continuation")
  }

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
    modeID: "native", versions: receipt.versions, platform: receipt.platform, launch: receipt.launch, mode: receipt.launchMode, linuxImage: receipt.linuxImage.status,
    cursor: replay.cursor, terminal: replay.sequence.at(-1).seq, providerAcceptances: replay.providerAcceptances,
    guardedEffects, controlledEffects, effects: { approval: approval.effects, lateApproval: cancellation.effects, rejection: denial.effects },
    observationWindow: replay.observationWindow, cancellation: cancellation.compatibility, lateCallback: cancellation.lateCallback,
  }))
}, 160_000)

function lightReplay() {
  const versions = preflight()["bench/hybrid/harness"]
  const run = Bun.spawnSync(["node", "bench/hybrid/harness/verify.mjs", "bench/hybrid/harness", "--event-contract"],
    { timeout: 150_000 })
  expect(run.exitCode, run.stderr.toString()).toBe(0)
  return { versions, ...JSON.parse(run.stdout.toString()) }
}

test("light workerd resumes a dropped log after eviction without another submission", () => {
  const { versions, prefix, cursor, full, suffix, receipt, history, usage, modelCalls, toolReads } = lightReplay()
  const id = "msg_aboiteau-hybrid-receipt-probe"
  const sessionID = receipt.session
  const request = { id, sessionID, scenario: "light" }
  expect(cursor).toBe(4)
  expect(prefix.at(-1)).toEqual({ type: "log.synced", aggregateID: sessionID, seq: cursor })
  const rows = [...prefix.slice(0, -1), ...suffix]
  expect(rows).toEqual(full)
  const sequence = checkLog(rows, request)
  expect(history).toEqual([
    { type: "user", id },
    { type: "assistant", id: usage[0].assistantMessageID },
    { type: "assistant", id: usage[1].assistantMessageID },
    { type: "idle", id: expect.any(String) },
  ])
  for (const report of usage) {
    expect(rows[report.seq - 1].id).toBe(report.sourceID)
    expect(report.costUSD).toBe(0)
  }
  expect(() => checkLog(rows.toSpliced(cursor, 1), request)).toThrow("missing event")
  const drift = structuredClone(rows)
  drift[cursor].durable.version++
  expect(() => checkLog(drift, request)).toThrow("unsupported durable version")
  console.log(JSON.stringify({ modeID: "light", launch: "workerd", versions, id, sessionID, history,
    cursor, sequence, modelCalls, toolReads, usage, cancellation: "not exercised" }))
}, 160_000)
