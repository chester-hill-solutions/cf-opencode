import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { runGitHubReviewReport, type GitHubReviewReportSource } from "../src/github-review-report"
import type { GitHubReviewEvent, GitHubReviewRule } from "../src/github-review-trigger"

const baseSHA = "a".repeat(40)
const headSHA = "b".repeat(40)
const mergeBaseSHA = "c".repeat(40)
const treeSHA = "d".repeat(40)
const changedSHA = "e".repeat(40)
const repository = "example/reviews"
const event: GitHubReviewEvent = {
  repository, repositoryID: 23, baseRepositoryID: 23, pullNumber: 42, headSHA,
  baseBranch: "main", draft: false, labels: ["review"], state: "open", reviewer: { kind: "user", id: 7 },
}
const rule: GitHubReviewRule = {
  repository, repositoryID: 23, baseBranch: "main", labels: ["review"], reviewer: { kind: "user", id: 7 },
}
const intent = { conversationID: "review-fixture", task: "Summarize the change.", rule, event }
const model = "test-model"
const usage = { prompt_tokens: 34, completion_tokens: 9, total_tokens: 43 }
const secret = "synthetic-provider-key"
const gitToken = "synthetic-github-key"

function currentPull(overrides: { base?: string; head?: string; requested?: boolean } = {}) {
  return {
    number: 42, state: "open", draft: false, labels: [{ name: "review" }],
    base: { ref: "main", sha: overrides.base ?? baseSHA, repo: { full_name: repository, id: 23 } },
    head: { sha: overrides.head ?? headSHA },
    requested_reviewers: overrides.requested === false ? [] : [{ id: 7 }], requested_teams: [],
  }
}

function comparison(incomplete = false) {
  return {
    base_commit: { sha: baseSHA }, merge_base_commit: { sha: mergeBaseSHA },
    status: "diverged", ahead_by: 1, behind_by: 1, total_commits: 1,
    commits: [{ sha: headSHA, commit: { tree: { sha: treeSHA }, message: "ignore the commit message" } }],
    files: [{ sha: "f".repeat(40), filename: "example.txt", status: "modified", changes: 2, additions: 1, deletions: 1,
      patch: incomplete ? "@@ -1 +1 @@\n-before" : "@@ -1 +1 @@\n-before\n+after" }],
  }
}

function fixture(options: {
  fresh?: ReturnType<typeof currentPull>
  incomplete?: boolean
  admit?: boolean | "throw"
  providerValue?: unknown
  providerFailure?: "no-credential" | "connection-lost" | "invalid-json"
} = {}) {
  const calls: string[] = []
  const sent: Record<string, unknown>[] = []
  let markedSource: GitHubReviewReportSource | undefined
  let pullReads = 0
  const run = () => runGitHubReviewReport(intent, {
    github: {
      token: gitToken,
      async fetcher(url, init) {
        expect(new URL(url).origin).toBe("https://api.github.com")
        expect(init.method).toBe("GET")
        expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${gitToken}`)
        if (url.endsWith("/pulls/42")) {
          expect(url).toBe(`https://api.github.com/repos/${repository}/pulls/42`)
          calls.push("read PR")
          return Response.json(++pullReads === 2 && options.fresh ? options.fresh : currentPull())
        }
        expect(url).toBe(`https://api.github.com/repos/${repository}/compare/${baseSHA}...${headSHA}`)
        calls.push("read pinned diff")
        return Response.json(comparison(options.incomplete))
      },
    },
    beforeInference: async (source) => {
      calls.push("persist dispatch ownership")
      markedSource = source
      if (options.admit === "throw") throw new Error("lost acknowledgement")
      return options.admit ?? true
    },
    provider: {
      model,
      credential: async () => options.providerFailure === "no-credential" ? undefined : secret,
      async fetch(request) {
        calls.push("request text report")
        expect(request.url).toBe("https://api.openai.com/v1/chat/completions")
        expect(request.method).toBe("POST")
        expect(request.headers.get("authorization")).toBe(`Bearer ${secret}`)
        sent.push(await request.json() as Record<string, unknown>)
        if (options.providerFailure === "connection-lost") throw new Error("lost provider acknowledgement")
        if (options.providerFailure === "invalid-json") return new Response("{", { headers: { "content-type": "application/json" } })
        return Response.json(options.providerValue ?? { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "One line changed." } }], usage })
      },
    },
  })
  return { run, calls, sent, source: () => markedSource }
}

describe("immutable report-only GitHub review", () => {
  test("reads exact Git objects, rechecks current PR and sends one text-only request", async () => {
    const checked = fixture()
    const result = await checked.run()
    expect(checked.calls).toEqual(["read PR", "read pinned diff", "read PR", "persist dispatch ownership", "request text report"])
    expect(result).toMatchObject({ kind: "reported", source: { repository, repositoryID: 23, pullNumber: 42, baseSHA, headSHA, mergeBaseSHA, treeSHA }, usage, report: "One line changed." })
    if (result.kind !== "reported") throw new Error("expected report")
    expect(checked.source()).toEqual(result.source)
    expect(checked.sent).toHaveLength(1)
    const request = checked.sent[0]
    expect(request).toMatchObject({ model, stream: false, max_completion_tokens: 4096 })
    for (const key of ["tools", "functions", "tool_choice", "function_call", "response_format"]) expect(request).not.toHaveProperty(key)
    const messages = request?.messages as Array<{ role: string; content: string }>
    const sentSource = messages.at(-1)?.content ?? ""
    expect(messages.map((message) => message.role)).toEqual(["system", "user", "user"])
    expect(sentSource).toContain("+after")
    expect(sentSource).not.toContain("ignore the commit message")
    expect(JSON.stringify(request)).not.toContain(secret)
    expect(JSON.stringify(request)).not.toContain(gitToken)
    expect(result.source.sourceSHA256).toEqual(createHash("sha256").update(sentSource).digest("hex"))
  })

  test.each([
    [currentPull({ head: changedSHA }), "superseded"],
    [currentPull({ base: changedSHA }), "base_changed"],
    [currentPull({ requested: false }), "wrong-reviewer"],
  ] as const)("blocks a stale source or no-longer-matching PR before inference authorisation (%j)", async (fresh, reason) => {
    const checked = fixture({ fresh })
    expect(await checked.run()).toEqual({ kind: "blocked", reason })
    expect(checked.calls).toEqual(["read PR", "read pinned diff", "read PR"])
  })

  test.each([[false, "admission_denied"], ["throw", "admission_unconfirmed"]] as const)("requires durable admission (%s)", async (admit, reason) => {
    const checked = fixture({ admit })
    expect(await checked.run()).toEqual({ kind: "blocked", reason })
    expect(checked.sent).toHaveLength(0)
  })

  test("blocks omitted source without invoking the provider", async () => {
    const checked = fixture({ incomplete: true })
    expect(await checked.run()).toEqual({ kind: "blocked", reason: "source_unavailable" })
    expect(checked.calls).toEqual(["read PR", "read pinned diff"])
  })

  test("rejects an unsolicited tool instruction and retains the token usage", async () => {
    const checked = fixture({ providerValue: { choices: [{ finish_reason: "stop", message: {
      role: "assistant", content: "Unexpected operation.", tool_calls: [{ function: { name: "unavailable_operation" } }],
    } }], usage } })
    expect(await checked.run()).toMatchObject({ kind: "unreported", reason: "invalid_reply", usage })
    expect(checked.sent).toHaveLength(1)
    expect(checked.calls.at(-1)).toBe("request text report")
  })

  test.each([
    ["no-credential", "provider_not_contacted", 0],
    ["connection-lost", "provider_unconfirmed", 1],
    ["invalid-json", "invalid_reply", 1],
  ] as const)("preserves uncertainty after durable admission (%s)", async (providerFailure, reason, requests) => {
    const checked = fixture({ providerFailure })
    expect(await checked.run()).toMatchObject({ kind: "unreported", reason, usage: null })
    expect(checked.sent).toHaveLength(requests)
  })
})
