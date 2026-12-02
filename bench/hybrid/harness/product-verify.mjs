import assert from "node:assert/strict"
import { resolve } from "node:path"
import { createTestHarness } from "wrangler"
import { verifyWorkspaceMessage } from "./product-workspace-verify.mjs"

const root = resolve(process.argv[2] ?? import.meta.dirname)
const server = createTestHarness({ root, workers: [
  { configPath: resolve(root, "wrangler.product.json") },
  { configPath: resolve(root, "../../../stow/wrangler.json") },
] })
const idempotencyKey = "aboiteau-hybrid-product-message-v1"

try {
  await server.listen()
  const configured = await post("/configure")
  assert.equal(configured.ok, true)
  assert.equal(configured.settings.dailyBudgetUSD, 5)
  assert.equal(configured.settings.model, "aboiteau-fixture/receipt-reader")

  // This request enters ConversationMessagePipeline; its accepted receipt is
  // joined to the dispatched reservation through the production operation ID.
  const admitted = await post("/message", {
    text: "Read the fixture and return its exact value.",
    delivery: "queue",
    idempotencyKey,
  })
  assert.equal(admitted.ok, true, JSON.stringify(admitted))
  assert.equal(admitted.replayed, false)
  assert.equal(typeof admitted.sessionID, "string")
  assert.equal(admitted.turn.state, "running")

  const settled = await post("/settle")
  assert.equal(settled.result.status, "done", JSON.stringify(settled.result))
  assert.equal(settled.result.text, `local-fixture:${idempotencyKey}`)
  assert.equal(settled.result.operationId, settled.reservationID)
  assert.equal(settled.result.session, admitted.sessionID)
  assert.equal(settled.turnID, admitted.turn.id)
  assert.equal(settled.execution.sessionID, admitted.sessionID)
  assert.equal(settled.execution.terminalOutcome, "succeeded")
  assert.ok(settled.execution.terminalSeq > settled.terminal.seq)
  assert.equal(settled.reservationAfterRelease, null)
  assert.equal(settled.retirement.conversationID, settled.conversationID)
  assert.equal(settled.retirement.reservationID, settled.reservationID)
  assert.equal(settled.retirement.reason, "released")
  assert.equal(settled.retirement.released, true)
  assert.equal(settled.settings.input, 20)
  assert.equal(settled.settings.output, 2)
  assert.equal(settled.settings.reservedUSD, 0)
  assert.equal(settled.settledTurn.state, "completed")
  assert.equal(settled.phase, "idle")
  assert.equal(settled.turnCompletion.outcome, "completed")
  assert.equal(settled.fixtureReads, 1)
  assert.equal(settled.modelCalls, 2)
  assert.equal(settled.nativeBinding, false)

  const workspace = await verifyWorkspaceMessage(server)

  console.log(JSON.stringify({
    schemaVersion: 1,
    scope: "local product composition: production message pipeline, sessions, admissions, turn observation and Settings accounting over OpenCodeHarness + persistent Stow workspace tools",
    direct: { admitted, settled },
    workspace,
  }, null, 2))
} catch (error) {
  console.error(server.getLogs().slice(-20))
  throw error
} finally {
  await server.close()
}

async function post(path, body) {
  const response = await server.fetch(path, {
    method: "POST",
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(45_000),
  })
  const text = await response.text()
  assert.equal(response.status, 200, `${path} returned ${response.status}: ${text.slice(0, 3000)}`)
  return JSON.parse(text)
}
