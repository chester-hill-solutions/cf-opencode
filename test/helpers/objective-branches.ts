import { env, runInDurableObject } from "cloudflare:test"
import { expect } from "vitest"
import { inspect } from "../../integrations/harness/connect"
import { orders, origin, pilot, type Slot } from "../../integrations/harness/objective-spec"
import { branchScope } from "../../src/branch-grant"
import { sha256Hex } from "../../src/control-auth"
import type { Env } from "../../src/env"
import worker from "../../src/index"
import { ConversationStore } from "../../src/state"

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext

export async function grant(slot: Slot) {
  const token = crypto.randomUUID()
  const scope = { ...pilot, slots: [slot], expiresAt: new Date(Date.now() + 600_000).toISOString(), tokenSHA256: await sha256Hex(token) }
  return { token, scope }
}

type Grant = Awaited<ReturnType<typeof grant>>

function localWorker(grants: Grant[]) {
  const runtime = {
    WORKSPACE_PINNED_STARTS: "true",
    BRANCH_MCP_GRANTS: JSON.stringify(grants.map(item => item.scope)),
    CONVERSATION: env.CONVERSATION, SETTINGS: env.SETTINGS, TENANCY: env.TENANCY,
    API_RATE_LIMIT: env.API_RATE_LIMIT,
  } as Env
  return (url: string, init: RequestInit) => worker.fetch(new Request(url, init), runtime, ctx)
}

export function client(token: string, grants: Grant[]) {
  const transport = localWorker(grants)
  function invoke(name: string, args: object) {
    return transport(origin + "/mcp/branches", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + token },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    })
  }
  async function call(name: string, args: object) {
    const response = await invoke(name, args)
    expect(response.status).toBe(200)
    const raw = await response.text()
    return JSON.parse(raw.split("\n").find(line => line.startsWith("data: "))?.slice(6) ?? raw).result
  }
  return { inspect: (pin?: string) => inspect(origin, token, pin, transport), invoke, call }
}

async function stored(key: string) {
  const stub = env.CONVERSATION.getByName(key)
  return runInDurableObject(stub, async (_instance, state) => {
    const snapshot = await new ConversationStore(state.storage).get()
    expect(snapshot.queue).toHaveLength(1)
    expect(snapshot.turns).toHaveLength(1)
    expect(snapshot.workspaceRepository?.expectedBaseCommit).toBe(pilot.expectedBaseCommit)
    return { turnID: snapshot.branchTask?.turnID, count: snapshot.turns?.length }
  })
}

async function loseAcknowledgement(response: Response) {
  // Consume the transport bytes without returning an acknowledgement to the submitting client.
  await response.arrayBuffer()
  throw new Error("Client disconnected.")
}

export async function admit(slot: Slot, own: Grant, peer: Grant) {
  const first = client(own.token, [own, peer])
  const before = await first.inspect()
  expect(before.branches).toMatchObject([{ slot, status: "unused" }])
  expect((await first.call("branch_status", { slot: peer.scope.slots[0] })).isError).toBe(true)
  const target = (await branchScope(own.scope)).branches[0]
  if (!target) throw new Error("Missing target")
  const order = { slot, ...orders[slot] }
  const start = await first.invoke("start_branch", order)
  if (slot === "contract") await expect(loseAcknowledgement(start)).rejects.toThrow("Client disconnected")
  else expect(start.ok && await start.text()).toContain("claimed")
  const original = await stored(target.key)
  const stub = env.CONVERSATION.getByName(target.key)
  await expect(runInDurableObject(stub, async (_instance, state) => state.abort())).rejects.toThrow(/called abort/i)
  return { original, key: target.key, scope: before.scope, order }
}

export async function recover(admitted: Awaited<ReturnType<typeof admit>>, replacement: Grant, peer: Grant) {
  const { original, key, scope, order } = admitted
  const second = client(replacement.token, [replacement, peer])
  const report = await second.inspect(scope)
  const row = report.branches[0]
  if (!row || !("turnID" in row)) throw new Error("Missing original branch receipt")
  expect(row.turnID).toBe(original.turnID)
  expect(row.state).toBe("queued")
  expect((await second.call("start_branch", order)).structuredContent.turn.id).toBe(row.turnID)
  expect(await stored(key)).toEqual(original)
  return { slot: order.slot, turnID: row.turnID, workURL: row.workURL, state: row.state, workingBranch: row.workingBranch }
}

export async function cancelQueued(row: Pick<Awaited<ReturnType<typeof recover>>, "slot" | "turnID">, own: Grant, peer: Grant) {
  const second = client(own.token, [own, peer])
  expect((await second.call("cancel_branch", { slot: row.slot, turnID: row.turnID })).structuredContent.cancellation.queuedCleared).toBe(true)
}
