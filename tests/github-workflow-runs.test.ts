import { expect, test } from "bun:test"
import { GitHubWorkflowRunsError, readGitHubWorkflowRuns } from "../src/github-workflow-runs"
import type { GithubFetch } from "../src/github-review-source"

const repository = "https://github.com/chester-hill-solutions/aboiteau"
const slug = "chester-hill-solutions/aboiteau"
const commit = "a".repeat(40)
const token = "fixture-github-token"
const repo = { id: 421, full_name: "chester-hill-solutions/aboiteau" }

function run(overrides: Record<string, unknown> = {}) {
  return { id: 1001, run_attempt: 2, workflow_id: 77, name: "CI", event: "push", head_sha: commit,
    status: "completed", conclusion: "success", updated_at: "2026-12-10T10:11:12Z", repository: repo, head_repository: repo, pull_requests: [], ...overrides }
}

function fetcherFor(payload: unknown, options: { repository?: unknown; runResponse?: Response; inspect?: (url: string, init: RequestInit) => void } = {}): GithubFetch {
  return async (url, init) => {
    options.inspect?.(url, init)
    if (url === `https://api.github.com/repos/${slug}`) return Response.json(options.repository ?? repo)
    if (url.startsWith(`https://api.github.com/repos/${slug}/actions/runs?`)) return options.runResponse ?? Response.json(payload)
    return new Response("unexpected", { status: 404 })
  }
}

function response(rows: unknown[], total = rows.length) { return { total_count: total, workflow_runs: rows } }

test("requests exact push runs with read headers and normalizes only same-repository SHA links", async () => {
  const requests: Array<{ url: string; init: RequestInit }> = []
  const result = await readGitHubWorkflowRuns({ repository, commit, token, fetcher: fetcherFor(response([run(), run({ id: 1002, status: "in_progress", conclusion: null })]), {
    inspect(url, init) { requests.push({ url, init }) },
  }) })
  expect(result.repositoryID).toBe(repo.id)
  expect(result.truncated).toBe(false)
  expect(result.runs).toEqual([
    { runID: 1001, attempt: 2, workflowID: 77, name: "CI", status: "completed", conclusion: "success", updatedAt: Date.parse("2026-12-10T10:11:12Z"), url: `${repository}/actions/runs/1001/attempts/2` },
    { runID: 1002, attempt: 2, workflowID: 77, name: "CI", status: "in_progress", conclusion: null, updatedAt: Date.parse("2026-12-10T10:11:12Z"), url: `${repository}/actions/runs/1002/attempts/2` },
  ])
  expect(requests.map(item => item.url)).toEqual([
    `https://api.github.com/repos/${slug}`,
    `https://api.github.com/repos/${slug}/actions/runs?head_sha=${commit}&event=push&per_page=8&exclude_pull_requests=true`,
  ])
  for (const { init } of requests) {
    const headers = new Headers(init.headers)
    expect(init.method).toBe("GET")
    expect(init.redirect).toBe("manual")
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(headers.get("accept")).toBe("application/vnd.github+json")
    expect(headers.get("x-github-api-version")).toBe("2022-11-28")
    expect(headers.get("authorization")).toBe(`Bearer ${token}`)
  }
  expect(JSON.stringify(result)).not.toContain(token)
})

test("omits mismatched and malformed rows but marks the result truncated", async () => {
  const result = await readGitHubWorkflowRuns({ repository, commit, fetcher: fetcherFor(response([
    run(), run({ id: 1002, head_sha: "b".repeat(40) }), run({ id: 1003, event: "pull_request" }),
    run({ id: 1004, head_repository: { id: 422, full_name: "fork/aboiteau" } }), run({ id: 1005, updated_at: "not-a-date" }),
  ], 5)) })
  expect(result.runs.map(item => item.runID)).toEqual([1001])
  expect(result.truncated).toBe(true)
})

test("returns explicit empty results, and rejects mismatched-only provider rows", async () => {
  const empty = await readGitHubWorkflowRuns({ repository, commit, fetcher: fetcherFor(response([])) })
  expect(empty).toEqual({ repositoryID: repo.id, runs: [], truncated: false })
  await expect(readGitHubWorkflowRuns({ repository, commit, fetcher: fetcherFor(response([run({ head_sha: "b".repeat(40) })], 1)) }))
    .rejects.toMatchObject({ code: "invalid_response" })
  await expect(readGitHubWorkflowRuns({ repository, commit, fetcher: fetcherFor(response([run({ status: "completed", conclusion: null })], 1)) }))
    .rejects.toMatchObject({ code: "invalid_response" })
})

test("caps provider runs at eight and reports when more matching results exist", async () => {
  const rows = Array.from({ length: 8 }, (_, index) => run({ id: 2000 + index }))
  const result = await readGitHubWorkflowRuns({ repository, commit, fetcher: fetcherFor(response(rows, 9)) })
  expect(result.runs).toHaveLength(8)
  expect(result.truncated).toBe(true)
  await expect(readGitHubWorkflowRuns({ repository, commit, fetcher: fetcherFor(response([...rows, run({ id: 3000 })], 9)) }))
    .rejects.toMatchObject({ code: "invalid_response" })
})

test("refuses API errors, redirects, repository identity drift, and invalid inputs safely", async () => {
  const redirect = new Response(null, { status: 302, headers: { location: "https://attacker.invalid/" } })
  for (const fetcher of [fetcherFor(null, { runResponse: new Response("private error body", { status: 403 }) }),
    fetcherFor(null, { runResponse: redirect }), fetcherFor(response([run()]), { repository: { id: 99, full_name: slug } })]) {
    await expect(readGitHubWorkflowRuns({ repository, commit, token, fetcher })).rejects.toBeInstanceOf(GitHubWorkflowRunsError)
  }
  const calls: string[] = []
  await expect(readGitHubWorkflowRuns({ repository: "https://github.com/owner/repo.git", commit, fetcher: async url => { calls.push(url); return Response.json(repo) } }))
    .rejects.toMatchObject({ code: "invalid_input" })
  await expect(readGitHubWorkflowRuns({ repository, commit: commit.toUpperCase(), fetcher: async url => { calls.push(url); return Response.json(repo) } }))
    .rejects.toMatchObject({ code: "invalid_input" })
  expect(calls).toEqual([])
})
