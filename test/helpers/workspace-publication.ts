import { expect, vi } from "vitest"

interface WorkspacePublicationFixture {
  repository: string
  workingBranch: string
  baseBranch: string
  token: string
  retainDraft?: boolean
  slack?: { channel: string; threadTs: string; botToken: string }
}

export function mockWorkspacePublication(input: WorkspacePublicationFixture) {
  const fullName = new URL(input.repository).pathname.slice(1)
  const calls: { operation: "read branch" | "find draft" | "create draft"; body?: unknown }[] = []
  const comments: { id: number; body: string }[] = []
  const evidenceCalls: string[] = []
  let nextCommentID = 40
  const slackMessages: string[] = []
  const remote: { head: string | null } = { head: null }
  let draftCreated = false

  function draft() {
    const repo = { full_name: fullName }
    return { number: 12, html_url: `${input.repository}/pull/12`, draft: true,
      head: { sha: remote.head, ref: input.workingBranch, repo }, base: { ref: input.baseBranch, repo } }
  }

  async function listEvidenceComments(): Promise<Response> {
    evidenceCalls.push("list evidence")
    return Response.json(comments.map(comment => ({ id: comment.id, html_url: `${input.repository}/issues/12#issuecomment-${comment.id}`, body: comment.body, user: { login: "fixture" } })))
  }

  async function createEvidenceComment(request: Request): Promise<Response> {
    expect(request.method).toBe("POST")
    evidenceCalls.push("write evidence")
    const created = { id: ++nextCommentID, body: String((await request.json() as { body: string }).body) }
    comments.push(created)
    return Response.json({ id: created.id, html_url: `${input.repository}/issues/12#issuecomment-${created.id}`, body: created.body, user: { login: "fixture" } }, { status: 201 })
  }

  async function patchEvidenceComment(request: Request, id: string): Promise<Response> {
    expect(request.method).toBe("PATCH")
    evidenceCalls.push("update evidence")
    const found = comments.find(comment => comment.id === Number(id))
    expect(found).toBeDefined()
    if (!found) return Response.json({ message: "missing" }, { status: 404 })
    found.body = String((await request.json() as { body: string }).body)
    return Response.json({ id: found.id, html_url: `${input.repository}/issues/12#issuecomment-${found.id}`, body: found.body, user: { login: "fixture" } })
  }

  async function evidenceResponse(request: Request, url: URL): Promise<Response | undefined> {
    if (url.pathname === `/repos/${fullName}/issues/12/comments`) {
      return request.method === "GET" ? listEvidenceComments() : createEvidenceComment(request)
    }
    const patch = /\/issues\/comments\/(\d+)$/.exec(url.pathname)
    return patch?.[1] ? patchEvidenceComment(request, patch[1]) : undefined
  }

  async function slackResponse(request: Request, url: URL): Promise<Response | undefined> {
    if (!input.slack || url.origin !== "https://slack.com") return undefined
    expect(request.headers.get("authorization")).toBe(`Bearer ${input.slack.botToken}`)
    expect(request.method).toBe("POST")
    const body = await request.json()
    if (url.pathname === "/api/reactions.add") {
      expect(body).toMatchObject({ channel: input.slack.channel, name: "eyes" })
      return Response.json({ ok: true })
    }
    expect(url.pathname).toBe("/api/chat.postMessage")
    expect(body).toMatchObject({ channel: input.slack.channel, thread_ts: input.slack.threadTs, text: expect.any(String) })
    slackMessages.push((body as { text: string }).text)
    return Response.json({ ok: true, ts: input.slack.threadTs })
  }

  const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (target, init) => {
    const request = new Request(target, init), url = new URL(request.url)
    const slack = await slackResponse(request, url)
    if (slack) return slack
    expect(url.origin).toBe("https://api.github.com")
    expect(request.headers.get("authorization")).toBe(`Bearer ${input.token}`)
    if (url.pathname === `/repos/${fullName}/git/matching-refs/heads/${encodeURIComponent(input.workingBranch)}`) {
      calls.push({ operation: "read branch" })
      return Response.json(remote.head ? [{ ref: `refs/heads/${input.workingBranch}`, object: { type: "commit", sha: remote.head } }] : [])
    }
    const evidence = await evidenceResponse(request, url)
    if (evidence) return evidence
    expect(url.pathname).toBe(`/repos/${fullName}/pulls`)
    if (request.method === "GET") {
      calls.push({ operation: "find draft" })
      // GitHub projects the open draft from the branch's current head.
      return Response.json(input.retainDraft && draftCreated ? [draft()] : [])
    }
    expect(request.method).toBe("POST")
    expect(remote.head).not.toBeNull()
    if (input.retainDraft) expect(draftCreated).toBe(false)
    calls.push({ operation: "create draft", body: await request.json() })
    draftCreated = true
    return Response.json(draft(), { status: 201 })
  })
  return { calls, fetcher, remote, slackMessages, comments, evidenceCalls, draft: () => draftCreated ? draft() : null }
}
