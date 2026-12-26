import assert from "node:assert/strict"
import { resolve } from "node:path"
import { createTestHarness } from "wrangler"

const root = resolve(process.argv[2] ?? import.meta.dirname)
const directOnly = process.argv.includes("--direct-only")
const server = createTestHarness({ root, workers: [{ configPath: resolve(root, "wrangler.json") }] })
async function submit(path, codemode = false) {
  const response = await server.fetch(path, { method: "POST", signal: AbortSignal.timeout(45000) })
  assert.equal(response.status, 200, (await response.clone().text()).slice(0, 3000))
  const row = await response.json()
  assert.equal(row.result.status, "done", JSON.stringify(row.result))
  assert.equal(typeof row.fixture, "string")
  assert.equal(row.codemode, codemode)
  assert.equal(row.result.text, codemode ? "alpha-7:beta-11" : row.fixture)
  assert.equal(row.result.operationId, row.receipt.operationId)
  assert.equal(row.result.session, row.receipt.session)
  assert.equal(row.nativeBinding, false)
  assert.equal(row.modelCalls, 2)
  assert.equal(row.toolReads, codemode ? undefined : 1)
  assert.equal(row.syntheticAlpha, codemode ? 1 : undefined)
  assert.equal(row.syntheticBeta, codemode ? 1 : undefined)
  if (codemode) {
    assert.ok(row.events.some(event => event.type === "session.tool.input.started" && event.detail.data.name === "execute"))
    const codeModeSuccess = row.events.find(event => event.type === "session.tool.success" && event.detail.data.metadata?.toolCalls)
    assert.deepEqual(codeModeSuccess?.detail.data.metadata.toolCalls, [
      { tool: "read_alpha", status: "completed" }, { tool: "read_beta", status: "completed" },
    ])
  }
  assert.deepEqual(row.usage.map(u => [u.sessionID, u.input, u.output]), Array(2).fill([row.receipt.session, 10, 1]))
  assert.equal(new Set(row.usage.map(u => u.sourceID)).size, 2)
  assert.ok(row.events.every((event, i) => event.id && Number.isSafeInteger(event.seq) && event.seq > (row.events[i - 1]?.seq ?? -1)), JSON.stringify(row.events))
  for (const u of row.usage) assert.ok(row.events.some(event => event.id === u.sourceID && event.seq === u.seq))
  return row
}
try {
  await server.listen()
  const replay = process.argv.includes("--event-contract")
  const first = await submit(replay ? "/drop" : "/submit")
  assert.equal(first.receipt.accepted, true)
  await server.getWorker().evictDurableObject("Probe", { name: "one-task" })
  if (replay) {
    const cursor = first.replay.prefix.at(-1).seq
    const resumed = await requestJSON("/resume?after=" + cursor)
    assert.notEqual(resumed.instance, first.instance)
    assert.deepEqual(resumed.history, first.replay.history)
    assert.deepEqual(resumed.rows, first.replay.full.slice(cursor))
    assert.deepEqual(resumed.usage, first.usage)
    assert.equal(resumed.modelCalls, 2)
    assert.equal(resumed.toolReads, 1)
    console.log(JSON.stringify({ ...first.replay, receipt: first.receipt, usage: first.usage,
      cursor, suffix: resumed.rows, modelCalls: resumed.modelCalls, toolReads: resumed.toolReads }))
  } else {
    await verifySubmissions(first)
  }
} catch (error) {
  console.error(server.getLogs().slice(-12))
  throw error
} finally {
  await server.close()
}

async function verifySubmissions(first) {
  const second = await submit("/submit")
  assert.equal(second.receipt.accepted, false)
  assert.notEqual(second.instance, first.instance)
  assert.deepEqual(second.result, first.result)
  assert.deepEqual(second.events, first.events)
  assert.deepEqual(second.usage, first.usage)

  if (directOnly) {
    console.log(JSON.stringify({ schemaVersion: 2, direct: { first, afterEviction: second } }, null, 2))
  } else {
    const codeFirst = await submit("/submit-codemode", true)
    assert.equal(codeFirst.receipt.accepted, true)
    await server.getWorker().evictDurableObject("Probe", { name: "codemode" })
    const codeAfterEviction = await submit("/submit-codemode", true)
    assert.equal(codeAfterEviction.receipt.accepted, false)
    assert.notEqual(codeAfterEviction.instance, codeFirst.instance)
    assert.deepEqual(codeAfterEviction.result, codeFirst.result)
    assert.deepEqual(codeAfterEviction.events, codeFirst.events)
    assert.deepEqual(codeAfterEviction.usage, codeFirst.usage)
    const initialAccounting = await requestJSON("/accounting/start")
    assert.equal(initialAccounting.stage, "ack-dropped")
    assert.equal(initialAccounting.receipt.accepted, true)
    assert.equal(initialAccounting.receipt.operationId, initialAccounting.reservationID)
    assert.equal(initialAccounting.result.operationId, initialAccounting.reservationID)
    assert.equal(initialAccounting.result.text, "alpha-7:beta-11")
    assert.equal(initialAccounting.droppedError, "usage report was rejected: 503")
    assert.equal(initialAccounting.reservation.reservationID, initialAccounting.reservationID)
    assert.equal(initialAccounting.reservation.dispatched, true)
    assert.equal(typeof initialAccounting.reservation.date, "string")
    assert.equal(typeof initialAccounting.turnID, "string")
    assert.ok(initialAccounting.turnID.length > 0)
    assert.equal(initialAccounting.nativeBinding, false)
    assert.equal(initialAccounting.modelCalls, 2)
    assert.equal(initialAccounting.syntheticAlpha, 1)
    assert.equal(initialAccounting.syntheticBeta, 1)
    assert.equal(initialAccounting.today.input, 10)
    assert.equal(initialAccounting.today.output, 1)
    assert.equal(initialAccounting.today.reservedUSD, 0.1)

    await server.getWorker().evictDurableObject("Probe", { name: "accounting" })
    await server.getWorker().evictDurableObject("Settings", { name: "global" })
    const reconciled = await requestJSON("/accounting/reconcile")
    assert.notEqual(reconciled.instance, initialAccounting.instance)
    assert.equal(reconciled.operationId, initialAccounting.reservationID)
    assert.equal(reconciled.result.operationId, initialAccounting.reservationID)
    assert.deepEqual(reconciled.result, initialAccounting.result)
    assert.equal(reconciled.turnID, initialAccounting.turnID)
    assert.equal(reconciled.terminal.sessionID, reconciled.result.session)
    assert.equal(reconciled.execution.terminalOutcome, "succeeded")
    assert.ok(reconciled.execution.terminalSeq > reconciled.terminal.seq)
    assert.equal(reconciled.reservationBeforeRelease.reservationID, initialAccounting.reservationID)
    assert.equal(reconciled.reservationBeforeRelease.date, initialAccounting.reservation.date)
    assert.equal(reconciled.reservationBeforeRelease.dispatched, true)
    assert.equal(reconciled.reservationAfterRelease, null)
    assert.equal(reconciled.retirement.reservationID, initialAccounting.reservationID)
    assert.equal(reconciled.retirement.date, initialAccounting.reservation.date)
    assert.equal(reconciled.retirement.reason, "released")
    assert.equal(reconciled.retirement.released, true)
    assert.equal(reconciled.today.input, 20)
    assert.equal(reconciled.today.output, 2)
    assert.equal(reconciled.today.reservedUSD, 0)
    assert.equal(reconciled.usageRows.length, 1)
    assert.equal(reconciled.usageRows.reduce((sum, row) => sum + row.input, 0), 20)
    assert.equal(reconciled.usageRows.reduce((sum, row) => sum + row.output, 0), 2)
    assert.equal(reconciled.accountingSnapshot.sessionID, reconciled.result.session)
    assert.equal(reconciled.accountingSnapshot.sessionSources.length, 2)
    assert.equal(new Set(reconciled.accountingSnapshot.sessionSources.map(row => row.sourceID)).size, 2)
    assert.equal(reconciled.accountingSnapshot.sessionSources.reduce((sum, row) => sum + row.input, 0), 20)
    assert.equal(reconciled.accountingSnapshot.sessionSources.reduce((sum, row) => sum + row.output, 0), 2)
    assert.ok(reconciled.accountingSnapshot.sessionSources.every(row => row.assistantMessageID))
    assert.equal(reconciled.modelCalls, 2)
    assert.equal(reconciled.syntheticAlpha, 1)
    assert.equal(reconciled.syntheticBeta, 1)
    assert.equal(reconciled.nativeBinding, false)
    console.log(JSON.stringify({ schemaVersion: 3, direct: { first, afterEviction: second }, codemode: { first: codeFirst, afterEviction: codeAfterEviction }, accounting: { initial: initialAccounting, reconciled } }, null, 2))
  }
}

async function requestJSON(path) {
  const response = await server.fetch(path, { method: "POST", signal: AbortSignal.timeout(45000) })
  assert.equal(response.status, 200, (await response.clone().text()).slice(0, 3000))
  return response.json()
}
