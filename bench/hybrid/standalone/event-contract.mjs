import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { readFile, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { graphs, verifyGraph, verifyMatrix } from "../../../scripts/portability/packages.ts"
import { start, tool, checkLog, snapshot, drop } from "./event-transcript.ts"
export { checkLog }
import { durableUsageEvent, UnknownUsagePriceError } from "../../../src/usage.ts"
import { PINNED_CHECKER_IMAGE } from "../vm/run.ts"

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const runtime = "runtime/opencode"
const harness = "bench/hybrid/harness"
const promptID = "msg_fixture463replay"

// #480 checks the locks and direct dependencies. Also check the client imported
// from the server tree and the transitive packages used by the benchmark SDK.
export const questionFormGapMode = process.argv[3] === "--question-form-gap"

export function preflight() {
  if (process.argv[2] === "--event-contract" && process.argv.length !== (questionFormGapMode ? 4 : 3)) {
    throw new Error("Usage: portable-opencode-verify.mjs --event-contract [--question-form-gap]")
  }
  const mismatch = structuredClone(graphs)
  mismatch.find(row => row.root === harness).allowed["@opencode/sdk"] = "2.6.5"
  assert.throws(() => verifyMatrix(mismatch), /@opencode\/sdk expected 2\.6\.4, found 2\.6\.5/)
  verifyMatrix(graphs)
  /** @type {Record<string, Record<string, string>>} */
  const versions = {}
  for (const root of [".", runtime, harness]) {
    const graph = graphs.find(row => row.root === root)
    verifyGraph(graph, join(repoRoot, root))
    const names = root === "." ? ["client"] : ["client", "sdk", "server", "schema", "plugin", "util"]
    const packages = names.map(name => "@opencode/" + name)
    if (root !== ".") packages.push("effect")
    versions[root] = {}
    for (const name of packages) {
      const pkg = JSON.parse(readFileSync(join(repoRoot, root, "node_modules", name, "package.json"), "utf8"))
      assert.equal(pkg.name, name)
      assert.equal(pkg.version, name === "effect" ? "4.1.0" : "2.6.4", `${root}: incompatible ${name}`)
      versions[root][name] = pkg.version
    }
  }
  return versions
}

export function usageProof(rows, sessionID) {
  const reports = rows.map(row => durableUsageEvent(row, sessionID)).filter(Boolean)
  const started = rows.filter(row => row.type === "session.step.started")
  assert.ok(started.length > 0)
  assert.equal(reports.length, started.length, "missing usage")
  for (const [index, report] of reports.entries()) {
    assert.ok(report.assistantMessageID)
    assert.equal(report.assistantMessageID, started[index].data.assistantMessageID)
    assert.deepEqual([report.input, report.output, report.costUSD], [10, 1, 0])
  }
  return reports
}

async function until(read) {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    const value = await read()
    if (value) return value
    await Bun.sleep(30)
  }
  throw new Error("event fixture deadline")
}

async function submit(client, location, scenario, mode = "") {
  const id = scenario === "replay" ? promptID : "msg_fixture463" + mode + scenario
  const { id: sessionID } = await client.session.create({ location, title: "Offline replay",
    model: { providerID: "portable-opencode-fixture", id: "bounded-workspace" } })
  assert.deepEqual(await client.session.context({ sessionID }), [])
  const text = scenario === "replay" ? "Fixture replay" : "CodeMode"
  const ack = await client.session.prompt({ sessionID, id, text, delivery: "queue" })
  assert.equal(ack.id, id)
  return { sessionID, id, scenario }
}

async function replayCase(client, location, providerState, calls) {
  const request = await submit(client, location, "replay")
  const { sessionID } = request
  await until(async () => await calls() === "accepted\n")
  const prefix = await drop(client, sessionID)
  const cursor = prefix[prefix.length - 1].durable.seq
  await writeFile(join(providerState, "release"), "yes")
  await client.experimental.session.wait({ sessionID }, { signal: AbortSignal.timeout(20_000) })
  const rows = [...prefix, ...await snapshot(client, sessionID, cursor)]
  const sequence = checkLog(rows, request)
  const usage = usageProof(rows, sessionID)
  const history = await client.session.context({ sessionID })
  assert.deepEqual(history.map(message => message.type), ["user", "assistant", "idle"])
  assert.equal(history[0].id, promptID)
  assert.equal(history[1].id, usage[0].assistantMessageID)
  assert.equal(history[1].content[0].text, "fixture completed")
  assert.equal(history[2].outcome, "succeeded")
  assert.equal(await calls(), "accepted\n")
  return { request, rows, history, cursor, sequence, usage }
}

// Only the tracing adapter requires Workers in this isolated Bun process.
async function controller(client, sessionID, requestID) {
  const { ConversationControlPlane } = await import("../../../src/conversation/control-plane.ts")
  const { ConversationDeliveryControls } = await import("../../../src/conversation/delivery-controls.ts")
  const { ConversationAdmissions } = await import("../../../src/conversation/admissions.ts")
  const { ConversationStore } = await import("../../../src/state.ts")
  const { newTurn } = await import("../../../src/turns.ts")
  const data = new Map()
  const storage = {
    get: async key => structuredClone(data.get(key)),
    put: async (key, value) => { data.set(key, structuredClone(value)) },
    delete: async key => data.delete(key),
    transaction: task => task(storage),
  }
  const store = new ConversationStore(storage)
  const turn = newTurn({ delivery: "queue", digest: "fixture", state: "running" })
  await store.patch({ phase: "running", turnID: turn.id, turns: [turn], sessionID, pending: { [requestID]: sessionID } })
  const admissions = new ConversationAdmissions({ store, storage, jobs: () => ({}) })
  const withLock = task => admissions.withLock(task)
  const controls = new ConversationDeliveryControls({
    storage, store, withLock, unavailable: async () => false, admitting: () => false,
    runtimeAvailable: () => true, schedule: async () => {},
    interrupt: id => client.session.interrupt({ sessionID: id, resume: false }),
  })
  const plane = new ConversationControlPlane({
    storage, store, withAdmissionLock: withLock, hasPendingRuntimeUpgrade: async () => false,
    withClient: task => task(client),
  })
  return {
    async stop() {
      const result = await controls.stop(undefined, { turnID: turn.id })
      assert.equal(result.outcome, "acknowledged")
      assert.equal((await store.getTurn(turn.id)).cancellation.requested, true)
    },
    reply: decision => plane.onPermission({ sessionID, requestID, decision }),
  }
}

// Observe the real live pair without promoting it to ordered deadline evidence.
async function observeApproval(client, location, calls) {
  const types = ["permission.asked", "permission.replied"]
  const controller = new AbortController()
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)])
  const events = client.event.subscribe({ types, signal })[Symbol.asyncIterator]()
  try {
    assert.equal((await events.next()).value.type, "server.connected")
    const approval = await permissionCase(client, location, "approve", calls)
    const asked = (await events.next()).value
    const replied = (await events.next()).value
    assert.deepEqual([asked.type, replied.type], types)
    assert.equal(asked.data.sessionID, approval.sessionID)
    assert.equal(replied.data.sessionID, approval.sessionID)
    assert.equal(asked.data.id, approval.requestID)
    assert.equal(asked.data.id, replied.data.requestID)
    assert.equal(replied.data.reply, "once")
    assert.ok(!asked.durable && !replied.durable)
    assert.ok(approval.sequence.every(row => !types.includes(row.type)))
    return { ...approval, wait: { types, cursor: null } }
  } finally {
    controller.abort()
    await events.return?.()
  }
}

async function permissionCase(client, location, scenario, calls, mode = "") {
  const guarded = mode === "guarded"
  const initial = await calls()
  const request = await submit(client, location, scenario, mode)
  const { sessionID } = request
  const pending = () => client.permission.list({ sessionID })
  const permission = await until(async () => (await pending())[0])
  assert.equal(permission.action, "fixture.approve")
  const before = await calls()
  assert.equal(before, initial + "accepted\n")
  const allow = () => client.permission.reply({ sessionID, requestID: permission.id, decision: "once" })
  const atPermission = await until(async () => {
    const rows = await snapshot(client, sessionID)
    return rows.at(-1).seq >= start.length + tool.length && rows
  })
  const cursor = atPermission.at(-1).seq
  assert.deepEqual(atPermission.at(-1), { type: "log.synced", aggregateID: sessionID, seq: cursor })
  assert.equal(cursor, start.length + tool.length)
  const boundary = mode === "controlled" && await controller(client, sessionID, permission.id)
  if (boundary && scenario === "approve") assert.equal((await boundary.reply("once")).status, 200)
  else if (boundary) await boundary.stop()
  else if (scenario === "approve") await allow()
  else await client.session.interrupt({ sessionID, resume: false })
  await client.experimental.session.wait({ sessionID }, { signal: AbortSignal.timeout(20_000) })
  const rows = [...atPermission.slice(0, -1), ...await snapshot(client, sessionID, cursor)]
  assert.deepEqual(await snapshot(client, sessionID), rows)
  const sequence = checkLog(rows, request)
  const usage = usageProof(rows, sessionID)
  const evidence = async () => {
    const actions = (await calls()).slice(initial.length).trim().split("\n")
    return { ...request, cursor, sequence, usage, actions, effects: actions.filter(action => action === "approved").length }
  }
  if (scenario === "approve") {
    assert.deepEqual(await pending(), [])
    const answer = rows.find(row => row.type === "session.text.ended")
    assert.ok(answer.data.text.includes("approved value"))
    assert.equal(await calls(), before + "approved\ncontinuation\n")
    if (guarded) {
      await assert.rejects(allow(), { _tag: "PermissionNotFoundError", requestID: permission.id })
      assert.equal(await calls(), before + "approved\ncontinuation\n")
      assert.deepEqual(await snapshot(client, sessionID), rows)
    }
    return { ...await evidence(), decision: "once", requestID: permission.id }
  }

  // Minimal upstream reproducer: only the synthetic callback can append a marker.
  assert.equal(rows.at(-2).data.reason, "user")
  assert.equal(await calls(), before)
  assert.equal((await pending())[0]?.id, permission.id, "recheck pinned cancellation behavior")
  if (boundary) {
    const decision = scenario === "deny" ? "reject" : "once"
    const response = await boundary.reply(decision)
    if (decision === "once") {
      assert.equal(response.status, 409)
      assert.deepEqual(await response.json(), { error: "not_pending" })
      assert.equal((await pending())[0]?.id, permission.id)
    } else {
      assert.equal(response.status, 200)
      assert.deepEqual(await pending(), [])
    }
    assert.deepEqual(await snapshot(client, sessionID), rows)
    assert.equal(await calls(), before)
    return { ...await evidence(), decision, status: response.status }
  }
  if (scenario === "deny") {
    await client.permission.reply({ sessionID, requestID: permission.id, decision: "reject" })
    assert.deepEqual(await pending(), [])
    assert.deepEqual(await snapshot(client, sessionID), rows)
    assert.equal(await calls(), before)
    return { ...await evidence(), decision: "reject" }
  }
  await allow()
  if (guarded) {
    await until(async () => await calls() === before + "guard-denied\n")
    assert.deepEqual(await snapshot(client, sessionID), rows)
    return { ...await evidence(), reason: "user", lateCallback: true, callbackDenied: true, compatibility: "blocked" }
  }
  await until(async () => await calls() === before + "approved\n")
  assert.deepEqual(await snapshot(client, sessionID), rows)
  return { ...await evidence(), reason: "user", lateCallback: true, compatibility: "blocked" }
}

async function questionFormGap({ startServer, stopServer, waitForFixtureModel, workspaceRoot }) {
  const location = { directory: workspaceRoot }
  const client = await startServer()
  await waitForFixtureModel(client, location)
  const types = ["form.created", "form.replied", "form.cancelled"]
  const controller = new AbortController()
  const events = client.event.subscribe({
    types, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]),
  })[Symbol.asyncIterator]()
  let pendingPrompt
  try {
    assert.equal((await events.next()).value.type, "server.connected")
    const sessionID = (await client.session.create({
      location, title: "Offline built-in question replay gap",
      model: { providerID: "portable-opencode-fixture", id: "bounded-workspace" },
    })).id
    pendingPrompt = client.session.prompt({
      sessionID, id: "msg_fixture439formgap", text: "QuestionGap",
      delivery: "queue",
    }).catch(() => undefined)
    const form = await until(async () => (await client.session.form.list({ sessionID }))[0])
    const created = (await events.next()).value
    assert.equal(created.type, "form.created")
    assert.equal(created.data.form.id, form.id)
    assert.equal(created.data.form.sessionID, sessionID)
    assert.ok(!created.durable, "the built-in form-created event must remain ephemeral in this probe")
    assert.equal((await client.session.form.get({ sessionID, formID: form.id })).state.status, "pending")

    const openRows = await snapshot(client, sessionID)
    const marker = openRows.at(-1)
    assert.equal(marker.type, "log.synced")
    const cursor = marker.seq
    assert.equal(cursor, start.length + tool.length)
    assert.equal(marker.aggregateID, sessionID)

    // Restart the actual pinned server while the built-in question is still open.
    await stopServer()
    const reopened = await startServer()
    await waitForFixtureModel(reopened, location)
    assert.deepEqual(await reopened.session.form.list({ sessionID }), [], "form cache unexpectedly survived cold restart")
    const full = await snapshot(reopened, sessionID)
    const suffix = await snapshot(reopened, sessionID, cursor)
    checkLog(full, { sessionID, id: "msg_fixture439formgap", scenario: "cancel" })
    assert.deepEqual(openRows.slice(0, -1), full.slice(0, cursor))
    assert.deepEqual(suffix, full.slice(cursor))
    return {
      case: "builtin-question-form-cold-restart-gap",
      runtime: "pinned OpenCode 2.6.4, direct loopback server, deterministic local provider",
      sessionID, promptID: "msg_fixture439formgap", formID: form.id, formCreatedLive: true,
      formPendingBeforeRestart: true, formListAfterRestart: 0, cursor,
      fullReplayRows: full.map(row => row.type), suffixReplayRows: suffix.map(row => row.type),
      missingDurableFormTransitions: true, executionInterruptedAfterRestart: true,
      interruptionTerminalObserved: "session.execution.interrupted",
    }
  } finally {
    controller.abort()
    await events.return?.()
    void pendingPrompt
  }
}

export async function episode({
  startServer, stopServer, waitForFixtureModel, workspaceRoot, providerState,
}) {
  if (questionFormGapMode) {
    return { schemaVersion: 1, compatibility: "blocked", native: { questionFormGap: await questionFormGap({
      startServer, stopServer, waitForFixtureModel, workspaceRoot,
    }) } }
  }
  const location = { directory: workspaceRoot }
  const client = await startServer()
  await waitForFixtureModel(client, location)
  await writeFile(join(providerState, "calls"), "")
  const calls = () => readFile(join(providerState, "calls"), "utf8")
  const { request, rows, history, cursor, sequence, usage } = await replayCase(client, location, providerState, calls)
  await stopServer()
  const resumed = await startServer()
  const { sessionID } = request
  assert.equal((await resumed.session.get({ sessionID })).id, sessionID)
  await waitForFixtureModel(resumed, location)
  assert.deepEqual(await resumed.session.context({ sessionID }), history)
  assert.deepEqual(await snapshot(resumed, sessionID), rows)
  assert.deepEqual(await snapshot(resumed, sessionID, cursor), rows.slice(cursor))
  assert.equal(await calls(), "accepted\n")

  const bad = structuredClone(rows)
  bad[cursor].durable.seq++
  assert.throws(() => checkLog(bad, request), /cursor gap/)
  bad[cursor].durable.seq--
  bad[cursor].durable.version++
  assert.throws(() => checkLog(bad, request), /unsupported durable version/)
  assert.throws(() => checkLog(rows.toSpliced(cursor, 1), request), /missing event/)
  const unpriced = structuredClone(rows)
  delete unpriced.find(row => row.type === "session.step.ended").data.cost
  assert.throws(() => usageProof(unpriced, sessionID), UnknownUsagePriceError)

  const approval = await observeApproval(resumed, location, calls)
  const cancellation = await permissionCase(resumed, location, "cancel", calls)
  const denial = await permissionCase(resumed, location, "deny", calls)
  Bun.plugin({ name: "offline-tracing", setup(build) {
    build.module("cloudflare:workers", () => ({ loader: "object", exports: { tracing: { getActiveSpan: () => undefined } } }))
  } })
  const controlled = []
  for (const scenario of ["approve", "cancel", "deny"]) {
    controlled.push(await permissionCase(resumed, location, scenario, calls, "controlled"))
  }
  assert.deepEqual(controlled.map(proof => proof.effects), [1, 0, 0])
  await writeFile(join(providerState, "guarded"), "enabled")
  const guarded = []
  for (const scenario of ["approve", "cancel", "deny"]) {
    guarded.push(await permissionCase(resumed, location, scenario, calls, "guarded"))
  }
  assert.deepEqual(guarded.map(proof => proof.effects), [1, 0, 0])
  assert.equal(guarded[1].callbackDenied, true)
  const beforeRestart = await calls()
  assert.deepEqual(beforeRestart.trim().split("\n"), [
    "accepted",
    "accepted", "approved", "continuation", "accepted", "approved", "accepted",
    "accepted", "approved", "continuation", "accepted", "accepted",
    "accepted", "approved", "continuation", "accepted", "guard-denied", "accepted",
  ])
  await stopServer()
  const reopened = await startServer()
  await waitForFixtureModel(reopened, location)
  for (const proof of [approval, cancellation, denial, ...controlled, ...guarded]) {
    const rows = await snapshot(reopened, proof.sessionID)
    assert.deepEqual(checkLog(rows, proof), proof.sequence)
    assert.deepEqual(usageProof(rows, proof.sessionID), proof.usage)
    assert.deepEqual(await snapshot(reopened, proof.sessionID, proof.cursor), rows.slice(proof.cursor))
    assert.deepEqual(await reopened.permission.list({ sessionID: proof.sessionID }), [])
  }
  assert.equal(await calls(), beforeRestart)
  return {
    schemaVersion: 1, mismatchedSDK: "2.6.5 rejected before startup", compatibility: "blocked",
    launch: "runtime/opencode/server.ts", platform: { os: process.platform, arch: process.arch, bun: Bun.version },
    launchMode: "direct host process", linuxImage: { status: "not-run", referenceImageID: PINNED_CHECKER_IMAGE },
    light: { status: "separate workerd probe; see event-contract.test.ts" },
    native: { replay: { ...request, cursor, sequence, usage, messageIDs: history.map(message => message.id),
      providerAcceptances: 1, observationWindow: "prompt submission through post-restart suffix read",
      historyAfterRestart: "identical", gap: "rejected", versionDrift: "rejected", unpriced: "unknown" },
      approval, cancellation, denial, controlled, guarded },
  }
}
