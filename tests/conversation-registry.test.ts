import { expect, test } from "bun:test"

const { conversationRegistry } = await import("../src/conversation-registry" as string) as {
  conversationRegistry(storage: object, request: object, url: object): Promise<Response>
}

test("registry reads scope only for listing and path only after a valid POST key", async () => {
  const url = {
    get pathname(): never { throw new Error("unexpected path") },
    get searchParams(): never { throw new Error("unexpected scope") },
  }
  const post = { method: "POST", async json() { return {} } }
  expect((await conversationRegistry({}, post, url)).status).toBe(400)
  expect((await conversationRegistry({}, { method: "PATCH" }, url)).status).toBe(405)
})

test("registry compares timestamps in descending operand order", async () => {
  const trace: number[] = []
  const items = [1, 2].map(key => ({ key, get lastSeenAt() { trace.push(key); return key } }))
  const storage = { async list() { return items } }
  const result = await conversationRegistry(storage, { method: "GET" }, new URL("https://settings/conversations"))
  expect(trace).toEqual([1, 2, 2, 1])
  expect(await result.json()).toEqual({ conversations: [{ key: 2, lastSeenAt: 2 }, { key: 1, lastSeenAt: 1 }] })
})
