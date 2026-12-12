import { Database } from "bun:sqlite"
import { z } from "zod"
import { constantTimeEqual } from "../../src/control-auth"
import type { ObjectiveAccess } from "./objective-client-access"
import type { ObjectiveExecutionReceipt } from "./objective-execution"
import type { PilotReceipt } from "./objective-pilot-types"
import { objective } from "./objective-spec"

export const commands = {
  create: "Prepare the approved zero-spend local goal. Returns its ID without running anything.",
  status: "Read the local objective, state and next action. Does not return the receipt.",
  run: "Run this exact local objective once in the foreground. Another client may check status or cancel.",
  recover: "Recover the original local receipt by ID. Never resubmits the objective.",
  cancel: "Stop this local objective before execution or at the next safe boundary.",
}
export type Command = keyof typeof commands
type LocalReceipt = PilotReceipt | ObjectiveExecutionReceipt
type Runner = (signal: AbortSignal) => Promise<LocalReceipt>

const attention = {
  ready: "Review the fixed goal and base. Run by ID or cancel.",
  running: "The original client is running. Check status or cancel.",
  stopping: "Stop requested. Wait for local cleanup.",
  cancelled: "Cancelled. No result will be released.",
  interrupted: "The runner stopped reporting. Outcome unknown. Do not retry automatically.",
  completed: "Recover the original receipt by ID for local review. Publication stays disabled.",
  failed: "The local checks failed. No approved result is available.",
}
type State = keyof typeof attention
interface Entry {
  state: State
  updatedAt: number
  startedAt?: number
  finishedAt?: number
  result?: LocalReceipt
}

const lease = 30_000

function snapshot(access: ObjectiveAccess, row: Entry, include = false) {
  const { id, profile, planSHA256 } = access
  const { state, startedAt, finishedAt } = row
  return {
    id, profile, planSHA256, state, attention: attention[state], startedAt, finishedAt,
    goal: objective.goal, baseCommit: objective.expectedBaseCommit, spendCeilingUSD: objective.spendCeilingUSD,
    ...(include && state === "completed" ? { result: row.result } : {}),
  }
}

// A private journal for a single foreground invocation. The Worker still owns every branch claim.
function journal(access: ObjectiveAccess) {
  const db = new Database(access.database, { readwrite: true, create: false, strict: true })
  db.exec("PRAGMA busy_timeout = 3000")
  const select = db.query<{ data: string; seal: string }, []>("SELECT data, seal FROM operation WHERE id = 1")
  const write = db.query("INSERT OR REPLACE INTO operation VALUES(1, ?, ?)")
  function read(): Entry | undefined {
    const stored = select.get()
    if (!stored || !constantTimeEqual(access.seal(stored.data), stored.seal)) throw new Error("Unverified receipt.")
    if (stored.data === "uninitialized") return undefined
    const entry: Entry = JSON.parse(stored.data)
    if (["running", "stopping"].includes(entry.state) && Date.now() - entry.updatedAt > lease) entry.state = "interrupted"
    return entry
  }
  function update<T>(fn: (current: Entry, save: (entry: Entry) => void) => T, initialize = false) {
    return db.transaction(() => {
      access.check()
      const current = read()
      const save = (entry: Entry) => {
        const data = JSON.stringify({ ...entry, updatedAt: Date.now() })
        write.run(data, access.seal(data))
      }
      if (!current && !initialize) throw new Error("Create a local objective first.")
      const value: Entry = current ?? { state: "ready", updatedAt: Date.now() }
      if (!current) save(value)
      const result = fn(value, save)
      access.check()
      return result
    }).immediate()
  }
  return { update, close: () => db.close() }
}
type Journal = ReturnType<typeof journal>

function cancel(row: Entry): Entry {
  if (row.state === "ready") return { ...row, state: "cancelled", finishedAt: Date.now() }
  if (row.state === "running") return { ...row, state: "stopping" }
  return row
}

function monitor(db: Journal, access: ObjectiveAccess, stop: AbortController) {
  let checking = false
  const timer = setInterval(async () => {
    if (checking) return
    checking = true
    try {
      await access.require("claim")
      db.update((row, save) => {
        if (row.state === "running" || row.state === "stopping") save(row)
        if (row.state !== "running") stop.abort()
      })
    } catch { stop.abort() }
    finally { checking = false }
  }, 500)
  return () => clearInterval(timer)
}

function verifyProfile(access: ObjectiveAccess, result: LocalReceipt) {
  if (result.kind !== "local-objective-" + access.profile) throw new Error("Profile mismatch.")
  if (result.kind !== "local-objective-execution") return
  const { status, metrics, incorporation } = result.execution
  if (status !== "accepted" || incorporation !== "confirmed" || metrics.provider !== "scripted-loopback" || metrics.externalProviderCalls !== 0 ||
    metrics.paidUSD !== 0) throw new Error("Unverified execution.")
  verifyRecovery(result)
}

function sameSession(worker: ObjectiveExecutionReceipt["workers"][number] | undefined, proof: ObjectiveExecutionReceipt["execution"]["recoveredSessions"][number]) {
  return worker && worker.slot === proof.slot && worker.turnID === proof.turnID &&
    worker.sessionID === proof.sessionID && worker.toolCallID === proof.toolCallID
}

function distinctWorkers(workers: ObjectiveExecutionReceipt["workers"]) {
  const [first, second] = workers
  return workers.length === 2 && first?.slot === "contract" && second?.slot === "consumer" &&
    first.sessionID !== second.sessionID && first.turnID !== second.turnID
}

function verifyRecovery({ execution, workers }: ObjectiveExecutionReceipt) {
  if (!distinctWorkers(workers) || execution.recoveredSessions.length !== workers.length) throw new Error("Missing session receipt.")
  for (const [index, proof] of execution.recoveredSessions.entries()) {
    const worker = workers[index]
    if (!sameSession(worker, proof) || proof.originalPrompts !== 1 || proof.completedEdits !== 1 || proof.coldReplay !== "matched") {
      throw new Error("Unverified recovery.")
    }
  }
}

function checked(access: ObjectiveAccess, result: LocalReceipt) {
  verifyProfile(access, result)
  if (result.runID !== objective.runID ||
    result.goal !== objective.goal || result.baseCommit !== objective.expectedBaseCommit ||
    result.publication !== "simulated-only" || result.usage.providerCalls !== 0 || result.usage.paidUSD !== 0 ||
    result.usage.spendCeilingUSD !== 0 || !result.integration.accepted) throw new Error("Unexpected pilot result.")
  return result
}

async function execute(db: Journal, access: ObjectiveAccess, run: Runner) {
  const stop = new AbortController()
  const close = monitor(db, access, stop)
  let result: LocalReceipt | undefined
  try { result = checked(access, await run(stop.signal)) }
  catch { /* Never persist runner diagnostics or propagate them over the transport. */ }
  finally { close() }
  await access.require("recover")
  return db.update((row, save) => {
    if (row.state !== "running" && row.state !== "stopping") return snapshot(access, row)
    const success = result && !stop.signal.aborted && row.state === "running"
    const state = row.state === "stopping" ? "cancelled" : success ? "completed" : "failed"
    const updated: Entry = { ...row, state, finishedAt: Date.now(), ...(success ? { result } : {}) }
    save(updated)
    return snapshot(access, updated)
  })
}

export const commandSchema = (name: Command) => name === "status" || name === "create"
  ? z.strictObject({}) : z.strictObject({ id: z.uuid() })

export async function objectiveCommand(access: ObjectiveAccess, name: Command, input: unknown, run: Runner) {
  const args = commandSchema(name).parse(input)
  if ("id" in args && args.id !== access.id) throw new Error("Unknown local objective.")
  const operation = name === "create" || name === "run" ? "claim" : name === "cancel" ? "cancel" : "recover"
  await access.require(operation)
  const db = journal(access)
  try {
    const existing = db.update((row, save) => {
      if (name === "run" && row.state === "ready") {
        save({ ...row, state: "running", startedAt: Date.now() })
        return undefined
      }
      const updated = name === "cancel" ? cancel(row) : row
      if (updated !== row) save(updated)
      return snapshot(access, updated, name === "recover")
    }, name === "create")
    return existing ?? await execute(db, access, run)
  } finally { db.close() }
}
