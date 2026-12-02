import { describe, expect, test } from "bun:test"
import { credentialTool } from "./broker.ts"

function local(values: Record<string, string>) {
  return {
    workspaceId: "local",
    vault: { getSecret: async (_workspace: string, key: string) => values[key] ?? null },
  }
}

describe("standalone credential broker", () => {
  test("reads the local vault and redacts the provider response", async () => {
    const calls: Array<{ url: string; auth: string | null }> = []
    const fetcher = (async (input: Request | string | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        auth: new Headers(init?.headers).get("authorization"),
      })
      return Response.json({ echo: "re_secret_value_123" })
    })
    const tool = credentialTool(local({ "provider:resend:apiKey": "re_secret_value_123" }), fetcher)
    const result = await tool.execute({ provider: "resend", path: "/domains" })
    expect(calls).toEqual([{
      url: "https://api.resend.com/domains",
      auth: "Bearer re_secret_value_123",
    }])
    expect(result.content).toContain("HTTP 200")
    expect(result.content).toContain(JSON.stringify({ echo: "[redacted]" }))
    expect(result.content).not.toContain("re_secret_value_123")
  })

  test("refuses an unknown provider without a request", async () => {
    let called = 0
    const fetcher = async () => { called += 1; return Response.json({}) }
    const tool = credentialTool(local({}), fetcher)
    await expect(tool.execute({ provider: "nope", path: "/" })).rejects.toThrow("provider is not supported")
    expect(called).toBe(0)
  })

  test("applies the same operation policy as the hosted broker", async () => {
    let called = 0
    const fetcher = async () => { called += 1; return Response.json({}) }
    const tool = credentialTool(local({ "provider:github:token": "github_pat_secret_789" }), fetcher)
    await expect(tool.execute({ provider: "github", method: "DELETE", path: "/repos/o/r" }))
      .rejects.toThrow("is not allowed for this provider")
    expect(called).toBe(0)
  })
})
