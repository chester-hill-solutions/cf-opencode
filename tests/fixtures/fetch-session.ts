import { conversationKey } from "../../src/tenancy"

export const localName = "portable:session"
export const input = { text: "synthetic prompt", idempotencyKey: "original-key" }
export const origin = "https://harness.test"

export function sessionRequest(tenantID: string, token: string, action: string, { body, headers, name = localName, agentID = "default" }: { name?: string; body?: unknown; headers?: Record<string, string>; agentID?: string } = {}) {
  const key = conversationKey({ tenantID, agentID }, name)
  return new Request(origin + "/api/conversations/" + encodeURIComponent(key) + "/" + action, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json", "x-request-id": "caller", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

export function responseReader(response: Response) {
  if (!response.body) throw new Error("Missing event stream")
  return response.body.getReader()
}

export function sessionMessages(tenant: string, promptID: string) {
  return [
    { id: promptID, type: "user", content: [{ type: "text", text: input.text }] },
    { id: "answer", type: "assistant", finish: "stop", cost: 0.01, tokens: { input: 2, output: 1 },
      content: [{ type: "text", text: tenant + " final" }] },
  ]
}
