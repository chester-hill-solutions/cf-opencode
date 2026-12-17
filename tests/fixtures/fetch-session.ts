import { conversationKey } from "../../src/tenancy"

export const localName = "portable:session"
export const input = { text: "synthetic prompt", idempotencyKey: "original-key" }
export const origin = "https://harness.test"

export function sessionRequest(tenantID: string, token: string, action: string, { body, headers }: { body?: unknown; headers?: Record<string, string> } = {}) {
  const key = conversationKey({ tenantID, agentID: "default" }, localName)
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
