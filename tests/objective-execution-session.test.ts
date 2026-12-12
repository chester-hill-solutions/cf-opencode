import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { checkout, git, seed } from "../integrations/harness/objective-git"
import { runSession, verifyExecutionHistory } from "../integrations/harness/objective-execution-session"
import { pilot } from "../integrations/harness/objective-spec"

test("one pinned OpenCode worker edits via tools, recovers the session after disconnect and proves cold replay", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "aboiteau-session-"))
  try {
    const root = join(scratch, "worker")
    const source = join(scratch, "input")
    expect(await seed(source)).toBe(pilot.expectedBaseCommit)
    await checkout(root, source, "fixture/contract")
    const turnID = "turn_" + crypto.randomUUID()
    const observed: string[] = []
    const result = await runSession({
      home: join(scratch, "isolated"), root, slot: "contract", turnID,
      text: "Update the contract. Assignment " + turnID,
      onPrompt: text => { observed.push(text) }, signal: AbortSignal.timeout(45_000),
    })
    expect(observed).toHaveLength(3)
    expect(observed.every(text => text.includes(turnID))).toBe(true)
    expect(result.recovered).toMatchObject({ turnID, originalPrompts: 1, completedEdits: 1, messageID: "msg_" + turnID })
    expect(result.attempt).toMatchObject({ turnID, sessionID: result.recovered.sessionID, localProviderCalls: 3, externalProviderCalls: 0 })
    expect(result.attempt.resumedMs).toBeGreaterThanOrEqual(result.attempt.interruptedMs)
    expect(await git(root, "status", "--porcelain")).toBe("M contract.json")
    expect(await readFile(join(root, "contract.json"), "utf8")).toBe('{"unit":"mill","scale":1000}\n')
  } finally { await rm(scratch, { recursive: true, force: true }) }
}, 60_000)

test("a duplicate edit, different target or second prompt invalidates an otherwise successful replay", () => {
  const event = (type: string, fields: object = {}) => ({
    id: crypto.randomUUID(), type: "session." + type, durable: { aggregateID: "session" },
    data: { sessionID: "session", ...fields },
  })
  const action = (name: string, path = "contract.json") => [
    event("tool.input.started", { name }), event("tool.called", { id: name + "_contract", input: { path } }),
    event("tool.success", { id: name + "_contract" }),
  ]
  const initial = [event("inbox.enqueued", { inboxID: "msg_1" }), event("inbox.delivered", { inboxID: "msg_1" }),
    event("execution.started"), ...action("read")]
  const accepted = [...initial, ...action("edit"), event("execution.succeeded")]
  expect(verifyExecutionHistory(accepted, "contract", "msg_1")).toBe("edit_contract")
  for (const bad of [[...initial, ...action("edit", "consumer.json"), event("execution.succeeded")],
    [...accepted, ...action("edit")], [...accepted, event("inbox.enqueued")], accepted.slice(0, -1)]) {
    expect(() => verifyExecutionHistory(bad, "contract", "msg_1")).toThrow()
  }
})
