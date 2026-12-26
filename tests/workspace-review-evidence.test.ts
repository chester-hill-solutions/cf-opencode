import { describe, expect, test } from "bun:test"
import {
  composeReviewEvidence, formatReviewEvidenceComment, parseReviewEvidenceRecord, parseReviewEvidenceSummary,
  redactReviewEvidenceText, reviewEvidenceMarker, reviewEvidenceRevisionMarker, summarizeReviewEvidence,
  type ReviewEvidenceCheck,
} from "../src/workspace-review-evidence"
import { upsertPullRequestComment, WorkspacePublicationError } from "../src/workspace-publication"

const originalFetch = globalThis.fetch
const requestID = "11111111-1111-4111-8111-111111111111"
const checkRequestID = "22222222-2222-4222-8222-222222222222"
const base = "a".repeat(40)
const commit = "b".repeat(40)
const tree = "c".repeat(40)
const repository = "https://github.com/chester-hill-solutions/callcaster"
const token = `gho_${"a".repeat(36)}`
const marker = reviewEvidenceMarker(requestID, commit)

function evidenceCheck(overrides: Partial<ReviewEvidenceCheck> = {}): ReviewEvidenceCheck {
  return {
    requestID: checkRequestID,
    argv: ["bun", "test", "test/example.test.ts"],
    status: "completed",
    outcome: "passed",
    exitCode: 0,
    finishedAt: 1700000001000,
    provenance: "local_operator",
    cleanup: "confirmed",
    ...overrides,
  }
}

function composed(overrides: Partial<Parameters<typeof composeReviewEvidence>[0]> = {}) {
  return composeReviewEvidence({
    requestID, repository, branch: "aboiteau/task", baseBranch: "master", base, commit, tree,
    pullRequest: { number: 5, url: `${repository}/pull/5`, draft: true },
    publishedAt: 1700000000000, checksState: "available", checks: [evidenceCheck()], now: 1700000000000,
    ...overrides,
  })
}

async function failure(promise: Promise<unknown>): Promise<WorkspacePublicationError> {
  try { await promise } catch (error) {
    if (error instanceof WorkspacePublicationError) return error
    throw error
  }
  throw new Error("Expected the operation to fail.")
}

describe("review evidence marker and record", () => {
  test("binds the marker to the publication request and exact commit", () => {
    expect(marker).toBe(`<!-- aboiteau-review-evidence:${requestID}:${commit} -->`)
    expect(() => reviewEvidenceMarker("not-a-uuid", commit)).toThrow(WorkspacePublicationError)
    expect(() => reviewEvidenceMarker(requestID, "short")).toThrow(WorkspacePublicationError)
  })

  test("round-trips a composed record and refuses malformed retained records", () => {
    const record = composed()
    expect(parseReviewEvidenceRecord(JSON.parse(JSON.stringify(record)))).toEqual(record)
    const missing = { ...record } as unknown as Record<string, unknown>
    delete missing.tree
    const bad: unknown[] = [
      missing,
      { ...record, extra: true },
      { ...record, delivery: "done" },
      { ...record, checksState: "partial" },
      { ...record, commentURL: "http://example.com/comment" },
      { ...record, attempts: 10001 },
      { ...record, failureReason: "permission_denied" },
      { ...record, failureReason: "green" },
      { ...record, checks: Array.from({ length: 65 }, () => evidenceCheck()) },
      { ...record, checks: [evidenceCheck({ argv: [] })] },
      { ...record, checks: [evidenceCheck({ outcome: "green" as never })] },
      { ...record, checks: [{ ...evidenceCheck(), commit }] },
    ]
    for (const value of bad) {
      expect(() => parseReviewEvidenceRecord(value)).toThrow(WorkspacePublicationError)
    }
  })

  test("summarizes delivery without exposing an undelivered comment URL", () => {
    const delivered = parseReviewEvidenceRecord({
      ...composed(), delivery: "delivered", commentID: 41,
      commentURL: `${repository}/issues/5#issuecomment-41`, attempts: 1,
    })
    expect(summarizeReviewEvidence(delivered)).toEqual({
      state: "delivered", commit, tree, commentURL: `${repository}/issues/5#issuecomment-41`,
    })
    const failed = parseReviewEvidenceRecord({ ...delivered, delivery: "failed" })
    expect(summarizeReviewEvidence(failed).commentURL).toBeNull()
    const denied = parseReviewEvidenceRecord({ ...failed, failureReason: "permission_denied" })
    expect(summarizeReviewEvidence(denied)).toEqual({
      state: "failed", commit, tree, commentURL: null, reason: "permission_denied",
    })
  })

  test("accepts retained v1 evidence records and parses v2 summaries including disabled and failures", () => {
    const record = composed()
    const v1 = { ...record, schemaVersion: 1 } as unknown as Record<string, unknown>
    delete v1.failureReason
    expect(parseReviewEvidenceRecord(v1)).toEqual(record)
    const secret = `ghp_${"b".repeat(36)}`
    const legacy = {
      ...record, schemaVersion: 1,
      checks: [{ ...record.checks[0], argv: ["bun", "test", secret, "/workspace/project/secret.txt", "Authorization: token abcdefghijklmnop"] }],
    } as unknown as Record<string, unknown>
    delete legacy.failureReason
    const migrated = parseReviewEvidenceRecord(legacy)
    expect(migrated.schemaVersion).toBe(2)
    expect(JSON.stringify(migrated)).not.toContain(secret)
    expect(JSON.stringify(migrated)).not.toContain("/workspace/project")
    expect(migrated.checks[0]?.argv.join(" ")).toContain("<redacted>")
    expect(migrated.checks[0]?.argv.join(" ")).toContain("<path>")
    expect(parseReviewEvidenceSummary({ state: "disabled", commit, tree, commentURL: null }))
      .toEqual({ state: "disabled", commit, tree, commentURL: null })
    expect(parseReviewEvidenceSummary({ state: "failed", commit, tree, commentURL: null, reason: "permission_denied" }))
      .toEqual({ state: "failed", commit, tree, commentURL: null, reason: "permission_denied" })
    for (const bad of [
      { state: "failed", commit, tree, commentURL: `${repository}/issues/5#issuecomment-41`, reason: "rate_limited" },
      { state: "disabled", commit, tree, commentURL: null, reason: "unknown" },
      { state: "failed", commit, tree, commentURL: null, reason: "green" },
      { state: "done", commit, tree, commentURL: null },
      { state: "pending", commit, tree, commentURL: null, extra: true },
    ]) expect(() => parseReviewEvidenceSummary(bad)).toThrow(WorkspacePublicationError)
  })
})

describe("review evidence comment formatting", () => {
  test("binds base, commit, tree and pull request links at the exact revision", () => {
    const body = formatReviewEvidenceComment(composed())
    expect(body.split("\n")[0]).toBe(marker)
    expect(body.split("\n")[1]).toBe(reviewEvidenceRevisionMarker(base, commit, tree))
    expect(body).toContain(`- Repository: ${repository}`)
    expect(body).toContain("- Branch: `aboiteau/task`")
    expect(body).toContain(`- Base: \`master\` at \`${base}\``)
    expect(body).toContain(`- Head commit: \`${commit}\``)
    expect(body).toContain(`- Tree: \`${tree}\``)
    expect(body).not.toContain("<redacted>")
    for (const value of [base, commit, tree, requestID, `[#5](${repository}/pull/5)`,
      `[Files changed](${repository}/pull/5/files)`, "2023-11-14T22:13:20.000Z", "A later head does not inherit these results"]) {
      expect(body).toContain(value)
    }
  })

  test("keeps the canonical revision marker stable across different publication requests", () => {
    const otherRequest = "99999999-9999-4999-8999-999999999999"
    const first = formatReviewEvidenceComment(composed())
    const second = formatReviewEvidenceComment(composed({ requestID: otherRequest }))
    const canonical = reviewEvidenceRevisionMarker(base, commit, tree)
    expect(first.split("\n")[1]).toBe(canonical)
    expect(second.split("\n")[1]).toBe(canonical)
    expect(first.split("\n")[0]).not.toBe(second.split("\n")[0])
  })

  test("redacts secret-like argv, URL credentials, env values and local paths in record and comment", () => {
    const secret = `ghp_${"a".repeat(36)}`
    const opaque = "Ab1".repeat(20)
    const argv = ["bun", "test", `TOKEN=${secret}`, `${secret}`, "https://user:pass@example.com/path?token=querysecret",
      "/Users/private/secret.txt", "@channel", opaque]
    const record = composed({ checks: [evidenceCheck({ argv })] })
    const stored = (record.checks[0]?.argv ?? []).join(" ")
    for (const hidden of [secret, "pass", "querysecret", "/Users/private", opaque]) expect(stored).not.toContain(hidden)
    expect(stored).toContain("TOKEN=<redacted>")
    expect(stored).toContain("<path>")
    const body = formatReviewEvidenceComment(record)
    for (const hidden of [secret, "user:pass", "querysecret", "/Users/private", opaque, "@channel"]) {
      expect(body).not.toContain(hidden)
    }
    expect(body).toContain("TOKEN=<redacted>")
    expect(body).toContain("<path>")
    expect(body).toContain("Command arguments are redacted before publication.")
  })

  test("redacts general POSIX, home, Windows spaced paths and auth schemes without leaking suffixes", () => {
    const cases: Array<[string, string]> = [
      ["/workspace/project/secret.txt", "<path>"],
      ["/Users/alice/My Documents/secret.txt", "<path>"],
      ['"/Users/alice/My Documents/secret.txt"', "<path>"],
      ["C:\\Users\\Alice\\My Documents\\secret.txt", "<path>"],
      ['"C:\\Users\\Alice\\My Documents\\secret.txt"', "<path>"],
      ["~/.ssh/id_rsa", "<path>"],
      ["/root/.npmrc", "<path>"],
      ["/opt/aboiteau-check", "<path>"],
      ["/usr/local/bin/tool", "<path>"],
      ["/mnt/data/file", "<path>"],
      ["/srv/app/config", "<path>"],
      ["/Volumes/Secret/file", "<path>"],
      ["/Library/Preferences/secret", "<path>"],
      ["Authorization: token abcdefghijklmnop", "Authorization: <redacted>"],
      ["Authorization: Bearer abcdefghijklmnop", "Authorization: <redacted>"],
      ["X-Api-Key: abcdefghijklmnop", "X-Api-Key: <redacted>"],
    ]
    for (const [input, expected] of cases) expect(redactReviewEvidenceText(input)).toBe(expected)
    const record = composed({ checks: [evidenceCheck({ argv: ["bun", ...cases.map(([input]) => input)] })] })
    const body = formatReviewEvidenceComment(record)
    for (const leak of ["workspace/project", "secret.txt", "My Documents", "Alice", "id_rsa", ".npmrc",
      "aboiteau-check", "/usr/", "/mnt/", "/srv/", "/Volumes", "/Library", "abcdefghijklmnop"]) {
      expect(body).not.toContain(leak)
    }
    expect(body.split("\n")[0]).toBe(marker)
    expect(body.split("\n")[1]).toBe(reviewEvidenceRevisionMarker(base, commit, tree))
    expect(body).toContain("### Not verified")
    expect(body).toContain("A later head does not inherit these results")
  })

  test("redacts paths adjacent to flags, schemes, hosts, home and UNC and leaves prose/URLs intact", () => {
    const cases: Array<[string, string]> = [
      ["gcc -I/workspace/include foo", "gcc -I<path> foo"],
      ["file:/etc/passwd", "file:<path>"],
      ["scp host:/workspace/file dest", "scp host:<path> dest"],
      ["PATH=x:~/.ssh/id_rsa", "PATH=<redacted>"],
      ["ssh user@host:/workspace/x", "ssh user@host:<path>"],
      ["\\\\server\\share\\secret", "<path>"],
      ["normal prose, tests pass at 10:30", "normal prose, tests pass at 10:30"],
      ["https://example.com/owner/repo", "https://example.com/owner/repo"],
    ]
    for (const [input, expected] of cases) expect(redactReviewEvidenceText(input)).toBe(expected)
    const body = formatReviewEvidenceComment(composed({
      checks: [evidenceCheck({ argv: ["echo", "normal prose", "https://example.com/owner/repo",
        "gcc", "-I/workspace/include", "scp", "host:/workspace/file"] })],
    }))
    expect(body.split("\n")[0]).toBe(marker)
    expect(body.split("\n")[1]).toBe(reviewEvidenceRevisionMarker(base, commit, tree))
    expect(body).toContain("normal prose")
    expect(body).toContain("https://example.com/owner/repo")
    expect(body).not.toContain("/workspace/include")
    expect(body).not.toContain("/workspace/file")
  })

  test("bounds redacted argv growth and skips only an invalid check", () => {
    const expanding = "AA=1 ".repeat(400).trim()
    const many = Array.from({ length: 12 }, () => expanding)
    const record = composed({ checks: [
      evidenceCheck({ argv: ["bun", "test", ...many] }),
      evidenceCheck({ argv: ["bun", "test", "second-valid"] }),
      evidenceCheck({ argv: [] }),
    ] })
    expect(record.checks).toHaveLength(2)
    const first = record.checks[0]?.argv ?? []
    expect(first.length).toBeLessThanOrEqual(64)
    expect(first.every((arg) => arg.length <= 2048)).toBe(true)
    expect(new TextEncoder().encode(first.join("")).length).toBeLessThanOrEqual(8192)
    expect(first.join(" ")).toContain("<redacted>")
    expect(record.checks[1]?.argv).toEqual(["bun", "test", "second-valid"])
    expect(parseReviewEvidenceRecord(JSON.parse(JSON.stringify(record)))).toEqual(record)
    const body = formatReviewEvidenceComment(record)
    expect(body).toContain("second-valid")
    expect(body).toContain("### Not verified")
    expect(body).toContain("A later head does not inherit these results")
  })

  test("reports matched checks with provenance and escapes table-breaking argv", () => {
    const body = formatReviewEvidenceComment(composed({
      checks: [evidenceCheck({ argv: ["bun", "test", "a|b", "x`y"], outcome: "failed", exitCode: 1 })],
    }))
    expect(body).toContain("a\\|b")
    expect(body).toContain("x'y")
    expect(body).toContain("| passed |".replace("passed", "failed"))
    expect(body).toContain("local checker")
    expect(body).toContain("confirmed")
  })

  test("reports a check without a result as its recorded status", () => {
    const body = formatReviewEvidenceComment(composed({
      checks: [evidenceCheck({ status: "queued", outcome: null, exitCode: null, finishedAt: null,
        provenance: null, cleanup: null })],
    }))
    expect(body).toContain("| queued | — | not recorded | unknown | unrecorded |")
  })

  test("states unverified revisions plainly instead of implying a pass", () => {
    const none = formatReviewEvidenceComment(composed({ checks: [] }))
    expect(none).toContain("No retained check matches this commit and tree.")
    const unavailable = formatReviewEvidenceComment(composed({ checksState: "unavailable" }))
    expect(unavailable).toContain("Retained check records were unavailable")
    expect(unavailable).not.toContain("test/example.test.ts")
  })

  test("bounds long check lists in the rendered body", () => {
    const many = Array.from({ length: 25 }, (_, index) => evidenceCheck({
      argv: ["bun", "test", `${"x".repeat(200)}-${index}`],
    }))
    const body = formatReviewEvidenceComment(composed({ checks: many }))
    expect(body).toContain("5 more retained checks are listed in Work.")
    expect(body.length).toBeLessThanOrEqual(12000)
    expect(body.split("\n")[0]).toBe(marker)
    expect(body).toContain("### Not verified")
    expect(body).toContain("A later head does not inherit these results")
  })

  test("drops whole rows within 12,000 characters and keeps markers, header and footer", () => {
    const longUrl = `${repository}/pull/5/${"segment.".repeat(400)}`
    const many = Array.from({ length: 25 }, (_, index) => evidenceCheck({
      argv: ["bun", "test", `case-${index} ${"step ".repeat(44)}`],
    }))
    const body = formatReviewEvidenceComment(composed({ checks: many, pullRequest: { number: 5, url: longUrl, draft: true } }))
    expect(body.length).toBeLessThanOrEqual(12000)
    expect(body.split("\n")[0]).toBe(marker)
    expect(body.split("\n")[1]).toBe(reviewEvidenceRevisionMarker(base, commit, tree))
    expect(body).toContain("### Not verified")
    expect(body).toContain("A later head does not inherit these results")
    const omitted = /_(\d+) more retained checks are listed in Work\._/.exec(body)
    expect(Number(omitted?.[1])).toBeGreaterThan(5)
  })

  test("uses the bounded minimal fallback when metadata alone exceeds 12,000 characters", () => {
    const hugeUrl = `${repository}/pull/5/${"segment.".repeat(2000)}`
    const check = evidenceCheck({ argv: ["bun", "test", `case-0 ${"step ".repeat(44)}`] })
    const body = formatReviewEvidenceComment(composed({
      checks: Array.from({ length: 25 }, () => check),
      pullRequest: { number: 5, url: hugeUrl, draft: true },
    }))
    expect(body.length).toBeLessThanOrEqual(12000)
    expect(body.split("\n")[0]).toBe(marker)
    expect(body.split("\n")[1]).toBe(reviewEvidenceRevisionMarker(base, commit, tree))
    expect(body).toContain("This summary exceeded the comment size limit.")
    expect(body).toContain("### Not verified")
    expect(body).toContain("A later head does not inherit these results")
    expect(body).toContain(commit)
    expect(body).toContain(tree)
    expect(body).not.toContain("segment.segment")
  })
})

interface FakeComment { id: number; body: string; author?: string }

interface CommentFixtureOptions {
  linkNextPages?: boolean
  failListStatus?: number
  failWriteStatus?: number
  failureHeaders?: Record<string, string>
  missingPatchStatus?: number
  badListUrl?: boolean
}

interface CommentFixtureState {
  comments: FakeComment[]
  options: CommentFixtureOptions
  nextID: number
}

function renderFixtureComment(state: CommentFixtureState, comment: FakeComment) {
  return {
    id: comment.id,
    html_url: state.options.badListUrl
      ? `https://github.com/other/repo/issues/5#issuecomment-${comment.id}`
      : `${repository}/issues/5#issuecomment-${comment.id}`,
    body: comment.body,
    ...(comment.author ? { user: { login: comment.author } } : {}),
  }
}

function failedResponse(state: CommentFixtureState, message: string, status: number): Response {
  return Response.json({ message }, state.options.failureHeaders
    ? { status, headers: state.options.failureHeaders } : { status })
}

async function serveCommentList(state: CommentFixtureState, url: URL): Promise<Response> {
  if (state.options.failListStatus) return failedResponse(state, "down", state.options.failListStatus)
  const page = Number(url.searchParams.get("page") ?? "1")
  const items = state.options.linkNextPages
    ? (page === 1 ? state.comments.slice(0, 1) : state.comments.slice(1))
    : state.comments
  const headers = state.options.linkNextPages && page < 2
    ? { link: `<https://api.github.com/next>; rel="next"` }
    : undefined
  return Response.json(items.map((comment) => renderFixtureComment(state, comment)), { headers })
}

async function serveCommentCreate(state: CommentFixtureState, payload: { body: string } | undefined): Promise<Response> {
  if (state.options.failWriteStatus) return failedResponse(state, "no", state.options.failWriteStatus)
  if (!payload) throw new Error("Missing comment body")
  const created = { id: ++state.nextID, body: payload.body }
  state.comments.push(created)
  return Response.json({
    id: created.id, html_url: `${repository}/issues/5#issuecomment-${created.id}`, body: created.body,
  }, { status: 201 })
}

async function serveCommentPatch(state: CommentFixtureState, id: string, payload: { body: string } | undefined): Promise<Response> {
  if (state.options.failWriteStatus) return failedResponse(state, "no", state.options.failWriteStatus)
  const found = state.comments.find((comment) => comment.id === Number(id))
  if (!found || !payload) return failedResponse(state, "missing", state.options.missingPatchStatus ?? 404)
  found.body = payload.body
  return Response.json({
    id: found.id, html_url: `${repository}/issues/5#issuecomment-${found.id}`, body: found.body,
  })
}

async function serveFixtureRequest(state: CommentFixtureState, request: Request, url: URL, payload: { body: string } | undefined): Promise<Response> {
  if (request.method === "GET" && url.pathname.endsWith("/issues/5/comments")) return serveCommentList(state, url)
  if (request.method === "POST" && url.pathname.endsWith("/issues/5/comments")) return serveCommentCreate(state, payload)
  const patch = /\/issues\/comments\/(\d+)$/.exec(url.pathname)
  if (request.method === "PATCH" && patch?.[1]) return serveCommentPatch(state, patch[1], payload)
  return Response.json({ message: "unexpected" }, { status: 404 })
}

function commentFixture(existing: FakeComment[] = [], options: CommentFixtureOptions = {}) {
  const state: CommentFixtureState = { comments: existing.map((comment) => ({ ...comment })), options, nextID: 900 }
  const calls: { method: string; path: string }[] = []
  const fetcher = async (target: Request | string | URL, init?: RequestInit): Promise<Response> => {
    const request = target instanceof Request ? target : new Request(String(target), init)
    const url = new URL(request.url)
    expect(url.origin).toBe("https://api.github.com")
    expect(request.headers.get("authorization")).toBe(`Bearer ${token}`)
    calls.push({ method: request.method, path: `${url.pathname}${url.search}` })
    const payload = init?.body ? JSON.parse(String(init.body)) as { body: string } : undefined
    return serveFixtureRequest(state, request, url, payload)
  }
  return { comments: state.comments, calls, fetcher: Object.assign(fetcher, { preconnect: originalFetch.preconnect }) }
}
function upsert(fetcher: (target: Request | string | URL, init?: RequestInit) => Promise<Response>, body = `${marker}\nnew evidence`) {
  return upsertPullRequestComment({ repository, pullNumber: 5, token, marker, body, fetcher: fetcher as typeof fetch })
}

describe("pull request evidence upsert", () => {
  test("creates one marked comment when none exists", async () => {
    const fixture = commentFixture()
    const result = await upsert(fixture.fetcher)
    expect(result).toEqual({ id: 901, url: `${repository}/issues/5#issuecomment-901` })
    expect(fixture.comments).toHaveLength(1)
    expect(fixture.calls.map((call) => call.method)).toEqual(["GET", "POST"])
  })

  test("updates the marked comment in place and leaves other comments alone", async () => {
    const fixture = commentFixture([
      { id: 41, body: `${marker}\nold evidence` },
      { id: 42, body: "a human note" },
    ])
    const result = await upsert(fixture.fetcher)
    expect(result.id).toBe(41)
    expect(fixture.comments).toEqual([
      { id: 41, body: `${marker}\nnew evidence` },
      { id: 42, body: "a human note" },
    ])
    expect(fixture.calls.map((call) => call.method)).toEqual(["GET", "PATCH"])
  })

  test("appends a new comment when only unmarked comments exist", async () => {
    const fixture = commentFixture([{ id: 7, body: "a human note" }])
    await upsert(fixture.fetcher)
    expect(fixture.comments.map((comment) => comment.id)).toEqual([7, 901])
  })

  test("finds the marked comment across listing pages", async () => {
    const fixture = commentFixture([
      { id: 7, body: "a human note" },
      { id: 41, body: `${marker}\nold evidence` },
    ], { linkNextPages: true })
    const result = await upsert(fixture.fetcher)
    expect(result.id).toBe(41)
    expect(fixture.calls.some((call) => call.path.includes("page=2"))).toBe(true)
  })

  test("fails closed on page overflow, listing and write failures, and foreign URLs", async () => {
    const overflow = async (): Promise<Response> => Response.json([], {
      headers: { link: `<https://api.github.com/next>; rel="next"` },
    })
    expect((await failure(upsert(overflow))).message).toContain("page limit")
    expect((await failure(upsert(commentFixture([], { failListStatus: 502 }).fetcher))).message)
      .toContain("comment lookup failed (502)")
    expect((await failure(upsert(commentFixture([], { failWriteStatus: 422 }).fetcher))).message)
      .toContain("comment write failed (422)")
    const foreign = commentFixture([{ id: 41, body: marker }], { badListUrl: true })
    expect((await failure(upsert(foreign.fetcher))).message).toContain("unexpected comment")
  })

  test("updates the stored comment ID directly and falls back to the marked comment when it is gone", async () => {
    const direct = commentFixture([
      { id: 41, body: `${marker}\nold evidence`, author: "fixture" },
      { id: 42, body: "a human note", author: "human" },
    ])
    const result = await upsertPullRequestComment({
      repository, pullNumber: 5, token, marker, author: "fixture", existingID: 41,
      body: `${marker}\nnew evidence`, fetcher: direct.fetcher as typeof fetch,
    })
    expect(result.id).toBe(41)
    expect(direct.calls.map((call) => call.method)).toEqual(["PATCH"])
    expect(direct.comments[0]?.body).toBe(`${marker}\nnew evidence`)

    const missing = commentFixture([
      { id: 41, body: `${marker}\nold evidence`, author: "fixture" },
    ])
    const recovered = await upsertPullRequestComment({
      repository, pullNumber: 5, token, marker, author: "fixture", existingID: 77,
      body: `${marker}\nnew evidence`, fetcher: missing.fetcher as typeof fetch,
    })
    expect(recovered.id).toBe(41)
    expect(missing.calls.map((call) => call.method)).toEqual(["PATCH", "GET", "PATCH"])
    expect(missing.comments).toEqual([{ id: 41, body: `${marker}\nnew evidence`, author: "fixture" }])

    const gone = commentFixture([
      { id: 41, body: `${marker}\nold evidence`, author: "fixture" },
    ], { missingPatchStatus: 410 })
    const afterGone = await upsertPullRequestComment({
      repository, pullNumber: 5, token, marker, author: "fixture", existingID: 77,
      body: `${marker}\nnew evidence`, fetcher: gone.fetcher as typeof fetch,
    })
    expect(afterGone.id).toBe(41)
    expect(gone.calls.map((call) => call.method)).toEqual(["PATCH", "GET", "PATCH"])
    expect(gone.comments).toEqual([{ id: 41, body: `${marker}\nnew evidence`, author: "fixture" }])
  })

  test("never patches quoted markers or another author's comment", async () => {
    const fixture = commentFixture([
      { id: 50, body: `> ${marker}\nquoted by a human`, author: "human" },
      { id: 51, body: `${marker}\nspoofed`, author: "human" },
      { id: 52, body: `a human note\n${marker}`, author: "fixture" },
    ])
    const result = await upsertPullRequestComment({
      repository, pullNumber: 5, token, marker, author: "fixture",
      body: `${marker}\nnew evidence`, fetcher: fixture.fetcher as typeof fetch,
    })
    expect(result.id).toBe(901)
    expect(fixture.comments.slice(0, 3).map((comment) => comment.body)).toEqual([
      `> ${marker}\nquoted by a human`, `${marker}\nspoofed`, `a human note\n${marker}`,
    ])
    expect(fixture.comments[3]?.author).toBeUndefined()
  })

  test("matches aliases on the first marker lines and classifies GitHub failures", async () => {
    const aliases = [reviewEvidenceRevisionMarker(base, commit, tree), reviewEvidenceMarker(requestID, commit)]
    const fixture = commentFixture([
      { id: 7, body: "a human note" },
      { id: 41, body: `${aliases[0]}\nold evidence`, author: "fixture" },
    ])
    const result = await upsertPullRequestComment({
      repository, pullNumber: 5, token, marker: aliases[1] ?? marker, aliases, author: "fixture",
      body: `${marker}\nnew evidence`, fetcher: fixture.fetcher as typeof fetch,
    })
    expect(result.id).toBe(41)
    const denied = await failure(upsert(commentFixture([], { failListStatus: 403 }).fetcher))
    expect(denied).toMatchObject({ failure: "permission_denied", httpStatus: 403 })
    const limited = await failure(upsert(commentFixture([], { failListStatus: 429 }).fetcher))
    expect(limited).toMatchObject({ failure: "rate_limited", httpStatus: 429 })
    const down = await failure(upsert(commentFixture([], { failListStatus: 502 }).fetcher))
    expect(down).toMatchObject({ failure: "unavailable", httpStatus: 502 })
    const unauthorized = await failure(upsert(commentFixture([], {
      failListStatus: 401, failureHeaders: { "retry-after": "60" },
    }).fetcher))
    expect(unauthorized).toMatchObject({ failure: "permission_denied", httpStatus: 401 })
    const missingRepository = await failure(upsert(commentFixture([], { failListStatus: 404 }).fetcher))
    expect(missingRepository).toMatchObject({ failure: "permission_denied", httpStatus: 404 })
    const gone = await failure(upsert(commentFixture([], { failListStatus: 410 }).fetcher))
    expect(gone).toMatchObject({ failure: "invalid_reference", httpStatus: 410 })
    const forbiddenRemaining = await failure(upsert(commentFixture([], {
      failListStatus: 403, failureHeaders: { "x-ratelimit-remaining": "0" },
    }).fetcher))
    expect(forbiddenRemaining).toMatchObject({ failure: "rate_limited", httpStatus: 403 })
    const forbiddenRetry = await failure(upsert(commentFixture([], {
      failListStatus: 403, failureHeaders: { "retry-after": "60" },
    }).fetcher))
    expect(forbiddenRetry).toMatchObject({ failure: "rate_limited", httpStatus: 403 })
    const forbiddenPlain = await failure(upsert(commentFixture([], {
      failListStatus: 403, failureHeaders: { "x-ratelimit-remaining": "5" },
    }).fetcher))
    expect(forbiddenPlain).toMatchObject({ failure: "permission_denied", httpStatus: 403 })
    const limitedHeaderless = await failure(upsert(commentFixture([], { failListStatus: 429 }).fetcher))
    expect(limitedHeaderless).toMatchObject({ failure: "rate_limited", httpStatus: 429 })
    const downRetry = await failure(upsert(commentFixture([], {
      failListStatus: 503, failureHeaders: { "retry-after": "60" },
    }).fetcher))
    expect(downRetry).toMatchObject({ failure: "unavailable", httpStatus: 503 })
  })

  test("rejects invalid references before calling GitHub", async () => {
    const fixture = commentFixture()
    for (const input of [
      { pullNumber: 0, marker, body: "evidence" },
      { pullNumber: 5, marker: "", body: "evidence" },
      { pullNumber: 5, marker, aliases: [""], body: "evidence" },
      { pullNumber: 5, marker, existingID: 0, body: "evidence" },
      { pullNumber: 5, marker, author: "", body: "evidence" },
      { pullNumber: 5, marker, body: "" },
    ]) {
      const error = await failure(upsertPullRequestComment({ repository, token, fetcher: fixture.fetcher, ...input }))
      expect(error.code).toBe("INVALID_PUBLICATION")
    }
    expect(fixture.calls).toEqual([])
  })
})