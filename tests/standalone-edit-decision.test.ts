import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { standaloneSessionRoutes } from "../scripts/standalone-session-routes"

test("standalone discard fences stale owners and replays a lost decision without touching the conflict", async () => {
  const directory = await mkdtemp(join(tmpdir(), "standalone-decision-"))
  try {
    const fixture = join(import.meta.dir, "fixtures/standalone-edit-decision.mjs")
    const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", fixture, directory], {
      env: {}, stdout: "ignore", stderr: "inherit",
    })
    expect(await child.exited).toBe(0)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("only the private peer may request a decision and it cannot supply ownership", async () => {
  const calls: unknown[] = []
  const route = standaloneSessionRoutes({
    conversationID: "conversation", apiToken: "developer", toolPeer: "peer",
    async message() { throw new Error("Unexpected admission") },
    async activeToolOwner() { return undefined },
    async editDecision(input) { calls.push(input); return {} },
  })
  const input = { action: "discard", candidateRevision: "ABCDEF01-2345-F678-0123-456789ABCDEF",
    call: { sessionID: "session", messageID: "message", callID: "call" } }
  const post = (token: string, body: unknown) => route(new Request("http://localhost/private/session/edit-decision", {
    method: "POST", headers: { authorization: "Bearer " + token }, body: JSON.stringify(body),
  }))
  expect((await post("developer", input)).status).toBe(401)
  expect((await post("peer", { ...input, turnID: "forged" })).status).toBe(400)
  expect((await post("peer", { ...input, call: { ...input.call, operationID: "forged" } })).status).toBe(404)
  expect((await post("peer", { ...input, candidateRevision: "invalid" })).status).toBe(400)
  expect(calls).toEqual([])
  expect((await post("peer", input)).status).toBe(200)
  expect(calls).toEqual([input])
})
