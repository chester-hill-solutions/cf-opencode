import { isAgentToolRoute } from "../src/agent-tool-route"
import { isConversationInteractionRequest } from "../src/worker-routes"
import { afterEach, describe, expect, test } from "vitest"
import { agentToolToken } from "../src/agent-tool-token"
import { handleAgentTool } from "../src/conversation/agent-tools"
import type { Triage } from "../src/issue-triage-report"

const REPOSITORY = "https://github.com/acme/widget"
const SHA = "0123456789abcdef0123456789abcdef01234567"
const TOKEN = "synthetic-container-control-token-at-least-32-characters"
const BEARER = agentToolToken(TOKEN)

const triage: Triage = {
  summary: "Status stays pending.",
  priority: "High",
  priorityConfidence: "medium",
  priorityReason: "The calls flow is broken.",
  missingInfo: [],
  questions: [],
  codeSections: [
    { path: "app/a.ts", lines: "1-2", why: "holds the write" },
    { path: "app/gone.ts", why: "hallucinated" },
  ],
  nextStep: "Trace the write.",
}

const binding = { schemaVersion: 1 as const, bindingID: "11111111-1111-4111-8111-111111111111", status: "bound" as const, baseCommit: SHA, repository: REPOSITORY, baseBranch: "main", workingBranch: "aboiteau/work" }

function request(body: unknown, token = BEARER) {
  return new Request("https://conversation/agent/triage", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  })
}

function ports(overrides: Partial<Parameters<typeof handleAgentTool>[2]> = {}) {
  return {
    controlToken: TOKEN,
    binding: async () => binding,
    token: async () => "synthetic-github-token",
    publish: async (_request: Request) => Response.json({ publication: { pullRequest: { url: "https://github.com/acme/widget/pull/9", number: 9 } } }),
    notify: async () => true,
    useWarm: async <T>(task: () => Promise<T>) => task(),
    control: () => ({ fetch: async () => Response.json({ committed: true, commit: "deadbeef" }) }),
    ...overrides,
  }
}

type Calls = { comments: Array<Record<string, unknown>>; graphql: Array<Record<string, unknown>> }

function graphqlMock(body: Record<string, unknown> | undefined, calls: Calls): Response {
  const query = String(body?.query ?? "")
  calls.graphql.push({ query, variables: body?.variables })
  if (query.includes("issueFields")) {
    return Response.json({ data: { repository: { issue: { id: "ISSUE" } }, organization: { issueFields: { nodes: [{ id: "FIELD", name: "Priority", options: [{ id: "OPT", name: "High" }] }] } } } })
  }
  if (query.includes("issueFieldValues")) {
    return Response.json({ data: { repository: { issue: { issueFieldValues: { nodes: [{ name: "High", field: { name: "Priority" } }] } } } } })
  }
  return Response.json({ data: { updateIssueFieldValue: { issue: { number: 7 } } } })
}

function restMock(url: string, body: Record<string, unknown> | undefined, calls: Calls): Response | undefined {
  if (url === "https://api.github.com/user") return Response.json({ login: "aboiteau-bot" })
  if (url.includes("/git/trees/")) return Response.json({ tree: [{ path: "app/a.ts" }], truncated: false })
  if (url.includes("/contents/app/a.ts")) return Response.json({ encoding: "base64", content: btoa("a\nb\nc\n") })
  if (url.includes("/issues/7/comments?per_page=100")) return Response.json([])
  if (!url.endsWith("/issues/7/comments")) return
  calls.comments.push(body ?? {})
  return Response.json({ html_url: "https://github.com/acme/widget/issues/7#issuecomment-1" })
}

function mockGitHub(): Calls {
  const calls: Calls = { comments: [], graphql: [] }
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined
    if (url === "https://api.github.com/graphql") return graphqlMock(body, calls)
    const response = restMock(url, body, calls)
    if (!response) throw new Error(`unexpected URL ${url}`)
    return response
  }) as typeof fetch
  return calls
}

const realFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = realFetch })

describe("agent tool authentication", () => {
  test("refuses a missing or wrong control token and a non-POST request", async () => {
    expect((await handleAgentTool(request({}, ""), "/agent/triage", ports())).status).toBe(401)
    expect((await handleAgentTool(request({}, "wrong-token"), "/agent/triage", ports())).status).toBe(401)
    const get = new Request("https://conversation/agent/triage", { headers: { authorization: `Bearer ${BEARER}` } })
    expect((await handleAgentTool(get, "/agent/triage", ports())).status).toBe(405)
  })

  test("forwards a publish request to the workspace publisher", async () => {
    const response = await handleAgentTool(request({ requestID: "4e9e3d2a-1b0a-4a5b-8c9d-2f3e4d5c6b7a" }), "/agent/publish", ports())
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ publication: { pullRequest: { url: "https://github.com/acme/widget/pull/9", number: 9 } } })
  })
})

describe("triage publishing", () => {
  test("refuses an unbound repository and an invalid triage", async () => {
    expect((await handleAgentTool(request({ repository: "https://github.com/acme/other", issue: 7, triage }), "/agent/triage", ports())).status).toBe(409)
    expect((await handleAgentTool(request({ repository: REPOSITORY, issue: 7, triage: { summary: "x" } }), "/agent/triage", ports())).status).toBe(400)
  })

  test("verifies paths, sets Priority, and posts one marker comment", async () => {
    const calls = mockGitHub()
    const response = await handleAgentTool(request({ repository: REPOSITORY, issue: 7, triage }), "/agent/triage", ports())
    expect(response.status).toBe(200)
    const result = await response.json() as { published: boolean; priority: string; dropped: string[] }
    expect(result).toMatchObject({ published: true, priority: "set", dropped: ["app/gone.ts"] })
    expect(calls.graphql.some(call => String(call.query).includes("updateIssueFieldValue"))).toBe(true)
    const comment = calls.comments[0]?.body
    expect(typeof comment).toBe("string")
    expect(String(comment)).toContain("<!-- issue-triage:v1 -->")
    expect(String(comment)).toContain(`${REPOSITORY}/blob/${SHA}/app/a.ts#L1-L2`)
    expect(String(comment)).not.toContain("app/gone.ts")
    expect(String(comment)).toContain("set on the Priority field")
  })

  test("posts the comment to the code channel without the HTML marker", async () => {
    mockGitHub()
    let posted: string | undefined
    const response = await handleAgentTool(request({ repository: REPOSITORY, issue: 7, triage }), "/agent/triage", ports({
      notify: async (text: string) => { posted = text; return true },
    }))
    expect(response.status).toBe(200)
    expect(posted).toContain("*Triage #7 — High*")
    expect(posted).toContain("<https://github.com/acme/widget/issues/7#issuecomment-1|Comment>")
    expect(posted).toContain("*Relevant code*")
    expect(posted).not.toContain("<!-- issue-triage:v1 -->")
  })

  test("forwards a commit to the warm control port and marks agent publish", async () => {
    const commits: string[] = []
    let publishHeader: string | null = null
    const commit = await handleAgentTool(request({ message: "Fix the write", paths: ["app/a.ts"] }), "/agent/commit", ports({
      control: () => ({
        fetch: async (_input: string, init?: RequestInit) => {
          commits.push(String(init?.body))
          return Response.json({ committed: true, commit: "0123456789abcdef" })
        },
      }),
    }))
    expect(commit.status).toBe(200)
    expect(await commit.json()).toMatchObject({ committed: true })
    expect(commits[0]).toContain("app/a.ts")

    const published = await handleAgentTool(request({ requestID: "4e9e3d2a-1b0a-4a5b-8c9d-2f3e4d5c6b7a" }), "/agent/publish", ports({
      publish: async (input: Request) => {
        publishHeader = input.headers.get("x-aboiteau-agent-publish")
        return Response.json({ publication: { pullRequest: { url: "https://github.com/acme/widget/pull/9", number: 9 } } })
      },
    }))
    expect(published.status).toBe(200)
    expect(publishHeader).toBe("1")
  })

  test("delivers an explicit code-chat message and refuses an empty one", async () => {
    const sent: string[] = []
    const deliver = ports({ notify: async (text: string) => { sent.push(text); return true } })
    const chat = (text: unknown) => new Request("https://conversation/agent/code-chat", {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${BEARER}` }, body: JSON.stringify({ text }),
    })
    expect((await handleAgentTool(chat("Sweep done: 2 issues."), "/agent/code-chat", deliver)).status).toBe(200)
    expect(sent).toEqual(["Sweep done: 2 issues."])
    expect((await handleAgentTool(chat(""), "/agent/code-chat", deliver)).status).toBe(400)
  })

  test("does not claim a Priority write that GitHub did not store", async () => {
    mockGitHub()
    const storage = globalThis.fetch
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined
      if (String(body?.query ?? "").includes("issueFieldValues")) {
        return Response.json({ data: { repository: { issue: { issueFieldValues: { nodes: [] } } } } })
      }
      return storage(input, init)
    }) as typeof fetch
    const response = await handleAgentTool(request({ repository: REPOSITORY, issue: 7, triage }), "/agent/triage", ports())
    const result = await response.json() as { priority: string }
    expect(result.priority).toBe("failed")
  })
})

test("public Worker route predicates preserve exact tool and interaction boundaries", () => {
  expect(isAgentToolRoute("/api/agent/workspace-status")).toBe(true)
  expect(isAgentToolRoute("/api/agent/workspace-status/")).toBe(false)
  const request = new Request("https://test", { method: "POST" })
  const matches = (path: string) => isConversationInteractionRequest(request, new URL("https://test" + path))
  expect(matches("/api//conversations/key/turns/a%2Fb/cancel")).toBe(true)
  expect(matches("/api/conversations/key/questions/%EF%BB%BF")).toBe(false)
  expect(matches("/api/other/key/questions/x")).toBe(false)
})
