import { describe, expect, test } from "bun:test"
import { GitHubReviewSourceError, readGitHubReviewDiff, readGitHubReviewRepository, readGitHubReviewSnapshot, type GithubFetch } from "../src/github-review-source"

import { backend } from "../src/blood/backend"
import { wasm } from "../src/blood/runtime"

const repository = "octo-org/project"
const payload = {
  number: 12,
  draft: false,
  state: "open",
  base: { ref: "main", sha: "b".repeat(40), repo: { full_name: repository, name: "project", id: 4321 } },
  head: { sha: "a".repeat(40) },
  labels: [{ name: "bug" }, { name: "triage" }],
  requested_reviewers: [{ id: 81 }],
  requested_teams: [{ id: 92 }],
}

function json(value: unknown, status = 200): Response { return Response.json(value, { status }) }

describe("readGitHubReviewRepository", () => {
  test("reads the exact canonical endpoint and returns only normalized identity", async () => {
    let requestedURL = ""
    let requestInit: RequestInit | undefined
    const fetcher: GithubFetch = async (url, init) => {
      requestedURL = url
      requestInit = init
      return json({ id: 4321, full_name: "Octo-Org/Project", name: "Project" })
    }
    await expect(readGitHubReviewRepository({ repository, fetcher })).resolves.toEqual({ repository, repositoryID: 4321 })
    expect(requestedURL).toBe("https://api.github.com/repos/octo-org/project")
    expect(requestInit?.method).toBe("GET")
    expect(requestInit?.redirect).toBe("manual")
    expect(new Headers(requestInit?.headers).get("authorization")).toBeNull()
  })

  test("sends the optional bearer token only to the fixed GitHub API host", async () => {
    let requestedURL = ""
    const authorizations: Array<string | null> = []
    const fetcher: GithubFetch = async (url, init) => {
      requestedURL = url
      authorizations.push(new Headers(init?.headers).get("authorization"))
      return json({ id: 4321, full_name: repository })
    }
    await readGitHubReviewRepository({ repository, token: "private-token", fetcher })
    expect(requestedURL).toBe("https://api.github.com/repos/octo-org/project")
    expect(authorizations.at(-1)).toBe("Bearer private-token")
  })

  test("rejects redirected, wrong-name, missing-ID, and malformed repository responses", async () => {
    const responses = [
      new Response(null, { status: 302, headers: { location: "https://evil.example/" } }),
      json({ id: 4321, full_name: "octo-org/reused-name" }),
      json({ full_name: repository }),
      json({ id: 0, full_name: repository }),
      json({ id: "4321", full_name: repository }),
    ]
    for (const response of responses) {
      await expect(readGitHubReviewRepository({ repository, token: "secret-token", fetcher: async () => response }))
        .rejects.toBeInstanceOf(GitHubReviewSourceError)
    }
  })
})

describe("readGitHubReviewSnapshot", () => {
  test("reads the canonical public endpoint with no caller-supplied request data", async () => {
    let requestedURL = ""
    let requestedInit: RequestInit | undefined
    const fetcher: GithubFetch = async (url, init) => {
      requestedURL = url
      requestedInit = init
      return json(payload)
    }

    const result = await readGitHubReviewSnapshot({ repository, pullNumber: 12, fetcher })
    expect(requestedURL).toBe("https://api.github.com/repos/octo-org/project/pulls/12")
    expect(requestedInit?.method).toBe("GET")
    expect(requestedInit?.redirect).toBe("manual")
    expect(new Headers(requestedInit?.headers).get("accept")).toBe("application/vnd.github+json")
    expect(new Headers(requestedInit?.headers).get("authorization")).toBeNull()
    expect(new Headers(requestedInit?.headers).get("user-agent")).toBe("aboiteau")
    expect(new Headers(requestedInit?.headers).get("x-github-api-version")).toBe("2022-11-28")
    expect(result).toEqual({
      repository, repositoryID: 4321, pullNumber: 12, headSHA: "a".repeat(40), baseSHA: "b".repeat(40), baseBranch: "main",
      draft: false, state: "open", labels: ["bug", "triage"], requestedUsers: [81], requestedTeams: [92],
    })
  })

  test("adds an optional bearer token without allowing untrusted headers", async () => {
    let requestHeaders: Headers | undefined
    let requestedURL = ""
    const fetcher: GithubFetch = async (url, init) => {
      requestedURL = url
      requestHeaders = new Headers(init?.headers)
      return json(payload)
    }
    await readGitHubReviewSnapshot({ repository, pullNumber: 12, token: "private-token", fetcher })
    expect(requestedURL).toBe("https://api.github.com/repos/octo-org/project/pulls/12")
    expect(requestHeaders?.get("authorization")).toBe("Bearer private-token")
    expect(requestHeaders?.get("accept")).toBe("application/vnd.github+json")
    expect(requestHeaders?.has("cookie")).toBe(false)
  })

  test("accepts case-preserved GitHub names and supported canonical repository forms", async () => {
    for (const [repo, displayName] of [["foo_", "Foo_"], [".github", ".GitHub"], ["_foo", "_Foo"]]) {
      const fetcher: GithubFetch = async () => json({
        ...payload,
        base: { ref: "main", sha: "b".repeat(40), repo: { full_name: `octo-org/${displayName}`, name: displayName, id: 4321 } },
      })
      const snapshot = await readGitHubReviewSnapshot({ repository: `octo-org/${repo}`, pullNumber: 12, fetcher })
      expect(snapshot.repository).toBe(`octo-org/${repo}`)
    }
  })

  test("rejects redirects, HTTP failures, wrong identities, and malformed payloads safely", async () => {
    const responses = [
      new Response(null, { status: 302, headers: { location: "https://evil.example/" } }),
      json({ message: "secret detail" }, 404),
      json({ ...payload, number: 13 }),
      json({ ...payload, base: { ...payload.base, repo: { full_name: "other/project", id: 4321 } } }),
      json({ ...payload, base: { ...payload.base, repo: { full_name: "octo-org/project", name: "different", id: 4321 } } }),
      json({ ...payload, head: { sha: "not-a-sha" } }),
      json({ ...payload, labels: [{ name: 4 }] }),
      json({ ...payload, requested_reviewers: [{ id: "81" }] }),
      json({ ...payload, requested_teams: null }),
      json(null),
      new Response("x".repeat(1024 * 1024 + 1), { status: 200 }),
    ]
    for (const response of responses) {
      const fetcher: GithubFetch = async () => response
      try {
        await readGitHubReviewSnapshot({ repository, pullNumber: 12, token: "secret-token", fetcher })
        throw new Error("expected failure")
      } catch (error) {
        expect(error).toBeInstanceOf(GitHubReviewSourceError)
        expect((error as Error).message).not.toContain("secret")
      }
    }
  })

  test("rejects noncanonical repositories and invalid pull numbers before fetching", async () => {
    let calls = 0
    const fetcher: GithubFetch = async () => { calls++; return json(payload) }
    for (const badRepository of ["Octo-org/project", "octo-org/../project", "https://github.com/o/r", "octo-org/project/extra", "octo-org/..", "octo-org/foo.", "octo-org/foo.git"]) {
      await expect(readGitHubReviewSnapshot({ repository: badRepository, pullNumber: 12, fetcher })).rejects.toBeInstanceOf(GitHubReviewSourceError)
    }
    for (const pullNumber of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(readGitHubReviewSnapshot({ repository, pullNumber, fetcher })).rejects.toBeInstanceOf(GitHubReviewSourceError)
    }
    expect(calls).toBe(0)
  })
})

const baseSHA = "b".repeat(40)
const headSHA = "a".repeat(40)
const mergeBaseSHA = "c".repeat(40)
const treeSHA = "d".repeat(40)
const validPatch = "@@ -1 +1,2 @@\n before\n+after"
const comparePayload = {
  base_commit: { sha: baseSHA },
  merge_base_commit: { sha: mergeBaseSHA },
  commits: [{ sha: headSHA, commit: { tree: { sha: treeSHA } } }],
  files: [{ filename: "src/a.ts", previous_filename: "src/old.ts", status: "renamed", patch: validPatch, additions: 1, deletions: 0 }],
}

describe("readGitHubReviewDiff", () => {
  test("reads the fixed unpaginated compare endpoint and returns only verified textual identity and patches", async () => {
    let requestedURL = ""
    let requestInit: RequestInit | undefined
    const fetcher: GithubFetch = async (url, init) => {
      requestedURL = url
      requestInit = init
      return json(comparePayload)
    }
    const result = await readGitHubReviewDiff({ repository, baseSHA, headSHA, fetcher })
    expect(requestedURL).toBe(`https://api.github.com/repos/octo-org/project/compare/${baseSHA}...${headSHA}`)
    expect(requestInit?.method).toBe("GET")
    expect(requestInit?.redirect).toBe("manual")
    expect(new Headers(requestInit?.headers).get("authorization")).toBeNull()
    expect(result).toEqual({
      repository, baseSHA, mergeBaseSHA, headSHA, treeSHA,
      files: [{ path: "src/a.ts", previousPath: "src/old.ts", status: "renamed", patch: validPatch, additions: 1, deletions: 0 }],
    })
    expect(JSON.stringify(result)).not.toMatch(/https?:|message|token/i)
  })

  test("sends the optional bearer token only to the fixed public API host", async () => {
    let requestedURL = ""
    let requestHeaders: Headers | undefined
    const fetcher: GithubFetch = async (url, init) => {
      requestedURL = url
      requestHeaders = new Headers(init?.headers)
      return json(comparePayload)
    }
    await readGitHubReviewDiff({ repository, baseSHA, headSHA, token: "private-token", fetcher })
    expect(requestedURL.startsWith("https://api.github.com/")).toBe(true)
    expect(requestHeaders?.get("authorization")).toBe("Bearer private-token")
    expect(requestHeaders?.has("cookie")).toBe(false)
  })

  test("rejects redirects, HTTP failures, identity mismatches, partial hunks, empty non-identical diffs, and the 300-file cap", async () => {
    const responses = [
      new Response(null, { status: 302, headers: { location: "https://evil.example/" } }),
      json({ message: "upstream detail" }, 404),
      json({ ...comparePayload, base_commit: { sha: "e".repeat(40) } }),
      json({ ...comparePayload, commits: [{ ...comparePayload.commits[0], sha: "e".repeat(40) }] }),
      json({ ...comparePayload, files: [{ ...comparePayload.files[0], patch: "@@ -1 +1,3 @@\n before\n+only-one" }] }),
      json({ ...comparePayload, files: [] }),
      json({ ...comparePayload, files: Array.from({ length: 300 }, (_, index) => ({ ...comparePayload.files[0], filename: `file-${index}.txt` })) }),
      json({ ...comparePayload, files: [{ ...comparePayload.files[0], patch: `@@ -1 +1,2 @@\n before\n+${"x".repeat(130 * 1024)}` }] }),
    ]
    for (const response of responses) {
      await expect(readGitHubReviewDiff({ repository, baseSHA, headSHA, fetcher: async () => response })).rejects.toBeInstanceOf(GitHubReviewSourceError)
    }
  })

  test("rejects an identical empty response when the compare response cannot verify the head identity", async () => {
    const response = json({ ...comparePayload, commits: [], files: [] })
    await expect(readGitHubReviewDiff({ repository, baseSHA, headSHA: baseSHA, fetcher: async () => response })).rejects.toBeInstanceOf(GitHubReviewSourceError)
  })

  test("accepts an empty identical comparison only with verified base, head, merge-base, and tree identity", async () => {
    const response = json({
      base_commit: { sha: baseSHA },
      merge_base_commit: { sha: baseSHA },
      commits: [{ sha: baseSHA, commit: { tree: { sha: treeSHA } } }],
      files: [],
    })
    await expect(readGitHubReviewDiff({ repository, baseSHA, headSHA: baseSHA, fetcher: async () => response })).resolves.toEqual({
      repository, baseSHA, mergeBaseSHA: baseSHA, headSHA: baseSHA, treeSHA, files: [],
    })
  })

  test("rejects invalid commit inputs before fetching", async () => {
    let calls = 0
    const fetcher: GithubFetch = async () => { calls++; return json(comparePayload) }
    await expect(readGitHubReviewDiff({ repository: "https://example.org", baseSHA, headSHA, fetcher })).rejects.toBeInstanceOf(GitHubReviewSourceError)
    await expect(readGitHubReviewDiff({ repository, baseSHA: "bad", headSHA, fetcher })).rejects.toBeInstanceOf(GitHubReviewSourceError)
    expect(calls).toBe(0)
  })
})

test("GitHub request plans restore bearer credentials only on the host", () => {
  const token = crypto.randomUUID()
  const source = { repository, token, pullNumber: 12 }
  const plan = backend.githubReviewSourceRequestPlan("snapshot", source)
  expect(plan.ok && plan.authorization).toBe(`Bearer ${token}`)
  expect(Buffer.from(wasm.memory.buffer).includes(token)).toBe(false)
  const workflow = backend.githubWorkflowRunsRequestPlan({
    repository: `https://github.com/${repository}`, commit: "a".repeat(40), token,
  })
  expect(workflow.ok && workflow.authorization).toBe(`Bearer ${token}`)
  expect(Buffer.from(wasm.memory.buffer).includes(token)).toBe(false)
  expect(backend.githubReviewSourceValidSnapshotInput(source)).toBe(true)
  expect(Buffer.from(wasm.memory.buffer).includes(token)).toBe(false)
  backend.githubReviewSourceParseSnapshot(payload, source)
  expect(Buffer.from(wasm.memory.buffer).includes(token)).toBe(false)
})

test("agent and report authorization omit only the credential field from Wasm", () => {
  const token = crypto.randomUUID()
  const body = { token: "ordinary body field" }
  const request = backend.agentToolsGithubRequest({ method: "POST", url: "https://example.test", token, hasBody: true, body })
  expect(request.headers.authorization).toBe(`Bearer ${token}`)
  expect(request.body).toBe(JSON.stringify(body))
  expect(Buffer.from(wasm.memory.buffer).includes(token)).toBe(false)
  const report = backend.githubReviewReportRequestPlan({ model: "m", token, task: "t", content: "c" })
  expect(report.headers.authorization).toBe(`Bearer ${token}`)
  expect(Buffer.from(wasm.memory.buffer).includes(token)).toBe(false)
})

test("review parsing reads the response before taking a credential snapshot", () => {
  const reads: string[] = []
  const token = crypto.randomUUID()
  const value = { get id() { reads.push("id"); return 1 }, full_name: repository }
  const input = { repository, get token() { reads.push("token"); return token } }
  expect(backend.githubReviewSourceParseRepository(value, input).ok).toBe(true)
  expect(reads).toEqual(["id", "token"])
  expect(Buffer.from(wasm.memory.buffer).includes(token)).toBe(false)
})
