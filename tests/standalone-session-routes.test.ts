import { expect, test } from "bun:test"
import { standaloneSessionRoutes } from "../scripts/standalone-session-routes"

test("only the developer admits a message, only the scoped peer resolves a dispatched tool", async () => {
  const messages: unknown[] = []
  const route = standaloneSessionRoutes({
    conversationID: "C1:repo", apiToken: "developer", toolPeer: "tool-peer",
    async message(body) { messages.push(body); return Response.json({ ok: true }) },
    async activeToolOwner(call) {
      if (call.messageID === "msg-active") return { operationID: "durable-reservation" }
      return undefined
    },
  })
  const post = (path: string, token: string, body: unknown) => route(new Request("http://localhost" + path, {
    method: "POST", headers: { authorization: "Bearer " + token }, body: JSON.stringify(body),
  }))
  const path = "/api/conversations/C1%3Arepo/messages"
  const lookup = "/private/session/tool-owner"
  const message = { text: "Inspect the repository", idempotencyKey: "one" }
  const call = { sessionID: "session", messageID: "msg-active", callID: "call" }
  expect((await post(path, "tool-peer", message)).status).toBe(401)
  expect((await post("/api/conversations/C2/messages", "developer", message)).status).toBe(404)
  expect(messages).toEqual([])
  expect((await post(path, "developer", message)).status).toBe(200)
  expect(messages).toEqual([message])
  expect((await post(lookup, "developer", call)).status).toBe(401)
  expect((await post(lookup, "tool-peer", { ...call, operationID: "supplied" })).status).toBe(400)
  expect((await post(lookup, "tool-peer", { ...call, messageID: "old" })).status).toBe(403)
  expect(await (await post(lookup, "tool-peer", call)).json()).toEqual({ operationID: "durable-reservation" })
})
