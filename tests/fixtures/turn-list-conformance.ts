import assert from "node:assert/strict"

export type TurnListHost = Readonly<{
  identity: Readonly<{ host: "worker" | "bun"; tenant: string; conversationID: string }>
  developerToken: string
  readerToken: string
  foreignToken: string
  submit(): Promise<Response>
  list(token: string): Promise<Response>
  missing(): Promise<Response>
  restart(): Promise<void>
  prompts(): number | Promise<number>
}>

/** Same authenticated passive-read contract on Worker and standalone Fetch. */
export async function exerciseTurnList(host: TurnListHost) {
  const submitted = await host.submit()
  assert.ok(submitted.status === 200 || submitted.status === 202, "original prompt must be accepted")
  const receipt = await submitted.json() as { turn?: { id?: string } }
  const turnID = receipt.turn?.id
  assert.ok(turnID, "submission must identify its original turn")

  const read = async (token: string) => {
    const response = await host.list(token)
    assert.equal(response.status, 200, "authorized read must return the scoped turn list")
    const body = await response.json() as { turns?: Array<{ id: string }> }
    assert.deepEqual(body.turns?.map(turn => turn.id), [turnID], "expected only the original turn")
  }
  await read(host.readerToken)
  await read(host.developerToken)
  for (const response of [await host.list("invalid-foreign-token"), await host.list(host.foreignToken), await host.missing()]) {
    assert.ok([401, 403, 404].includes(response.status), "denied, foreign or missing reads must fail closed")
    await response.arrayBuffer()
  }
  const promptCount = await host.prompts()
  assert.equal(promptCount, 1, "fixture must dispatch exactly one original prompt")

  await host.restart()
  await read(host.readerToken)
  const foreign = await host.list(host.foreignToken)
  assert.ok([401, 403, 404].includes(foreign.status), "foreign read after restart")
  await foreign.arrayBuffer()
  assert.equal(await host.prompts(), promptCount, "restart and read must not replay the prompt")
  return Object.freeze({
    version: 1,
    scenario: "authenticated-turn-list-v1",
    identity: host.identity,
    originalTurnVisible: true,
    stableAfterRestart: true,
    denied: true,
    foreignRejected: true,
    missingRejected: true,
    providerPrompts: promptCount,
  })
}
