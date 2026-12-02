import { expect, vi } from "vitest"

export function mockWorkspacePublication(input: { repository: string; workingBranch: string; baseBranch: string; token: string }) {
  const fullName = new URL(input.repository).pathname.slice(1)
  const calls: { operation: "read branch" | "find draft" | "create draft"; body?: unknown }[] = []
  const remote: { head: string | null } = { head: null }
  const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (target, init) => {
    const request = new Request(target, init), url = new URL(request.url)
    expect(url.origin).toBe("https://api.github.com")
    expect(request.headers.get("authorization")).toBe(`Bearer ${input.token}`)
    if (url.pathname === `/repos/${fullName}/git/matching-refs/heads/${encodeURIComponent(input.workingBranch)}`) {
      calls.push({ operation: "read branch" })
      return Response.json(remote.head ? [{ ref: `refs/heads/${input.workingBranch}`, object: { type: "commit", sha: remote.head } }] : [])
    }
    expect(url.pathname).toBe(`/repos/${fullName}/pulls`)
    if (request.method === "GET") {
      calls.push({ operation: "find draft" })
      return Response.json([])
    }
    expect(request.method).toBe("POST")
    expect(remote.head).not.toBeNull()
    calls.push({ operation: "create draft", body: await request.json() })
    const repo = { full_name: fullName }
    return Response.json({ number: 12, html_url: `${input.repository}/pull/12`, draft: true,
      head: { sha: remote.head, ref: input.workingBranch, repo }, base: { ref: input.baseBranch, repo },
    }, { status: 201 })
  })
  return { calls, fetcher, remote }
}
