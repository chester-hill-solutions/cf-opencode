import { expect, vi } from "vitest"

export function eyes(channel: string, timestamp: string) {
  return { channel, timestamp, name: "eyes" }
}

export function captureSlackReactions() {
  const endpoint = "https://slack.com/api/reactions.add"
  const slack = vi.fn(async (url: string, init?: RequestInit) => {
    if (url !== endpoint || init?.method !== "POST") throw new Error("Unexpected Slack request")
    return Response.json({ ok: true })
  })
  vi.stubGlobal("fetch", slack)

  // Ingress catches receipt errors. Check every attempted call after waitUntil settles.
  return (reaction?: ReturnType<typeof eyes>) => {
    expect(slack.mock.calls.map(([url, init]) => ({
      url, method: init?.method, authorization: new Headers(init?.headers).get("authorization"),
      body: JSON.parse(String(init?.body ?? "null")),
    }))).toEqual(reaction ? [{
      url: endpoint, method: "POST", authorization: "Bearer xoxb-test", body: reaction,
    }] : [])
  }
}
