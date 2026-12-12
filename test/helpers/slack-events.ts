export async function signedSlackEvent(event: Record<string, unknown>, {
  secret = "test-secret", eventID = "Ev-test", teamID = "T1", origin = "https://harness.test",
}: { secret?: string; eventID?: string; teamID?: string; origin?: string } = {}): Promise<Request> {
  const body = JSON.stringify({ type: "event_callback", team_id: teamID, event_id: eventID, event })
  const timestamp = String(Math.floor(Date.now() / 1_000))
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`v0:${timestamp}:${body}`))
  const signature = "v0=" + Array.from(new Uint8Array(mac), byte => byte.toString(16).padStart(2, "0")).join("")
  return new Request(new URL("/slack/events", origin), {
    method: "POST", body,
    headers: { "content-type": "application/json", "x-slack-request-timestamp": timestamp, "x-slack-signature": signature },
  })
}

export function captureSlackIntake(calls: Array<{ key: string; path: string; body: Record<string, unknown> }>) {
  return { getByName: (key: string) => ({
    async fetch(input: string, init?: RequestInit) {
      const request = new Request(input, init)
      const path = new URL(request.url).pathname
      if (path === "/agent-access/team/slack-check" && key.startsWith("workspace-directory:")) return Response.json({ policy: null })
      if (path !== "/slack/intake") return Response.json({ ok: true })
      const body = await request.json<Record<string, unknown>>()
      calls.push({ key, path, body })
      return Response.json({ key: body.key }, { status: 202 })
    },
  }) }
}
