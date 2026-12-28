import { expect, spyOn, test } from "bun:test"
import { createFeedbackIssue, currentFeedbackApproval, feedbackApproval, feedbackFingerprint } from "../src/harness-feedback-github.js"

const repo = "https://github.com/org/tools"
const marker = `<!-- aboiteau-harness-feedback:v1 ${"ab".repeat(32)} -->\n`
const issue = {
  number: 7, html_url: `${repo}/issues/7`, title: "A", body: marker, state: "open" as const,
  labels: [{ name: "feedback-ready" }, { name: "harness-feedback" }],
}
const event = {
  action: "labeled", label: issue.labels[0], sender: { type: "User" },
  repository: { id: 1, full_name: "Org/Tools" }, issue,
}

test("approval strips extra fields, requires exact marker, open issue and both labels", () => {
  const parse = (fields: object) => feedbackApproval({ ...event, issue: { ...issue, ...fields } }, repo)
  expect(parse({ extra: true })).toStrictEqual({ repositoryID: 1, issue })
  expect(parse({ title: "😀".repeat(65) })?.issue.title).toBe("😀".repeat(65))
  expect(parse({ body: marker + "\ud800" })?.issue.body).toBe(marker + "\ud800")
  for (const fields of [
    { pull_request: null }, { title: "😀".repeat(129) }, { labels: [issue.labels[0]] },
    { labels: [...issue.labels, ...Array(99).fill(issue.labels[0])] }, { state: "closed" },
    { body: marker.replace("ab".repeat(32), "AB".repeat(32)) }, { body: marker.trim() }, { body: marker.replace("\n", "\r\n") },
    { number: Number.MAX_SAFE_INTEGER + 1 }, { html_url: repo },
  ]) expect(parse(fields)).toBeUndefined()
})

test("approval preserves projected properties and Unicode boundaries without serializing extras", () => {
  const title = "😀".repeat(127) + "\ud800"
  const body = marker + "😀".repeat(8000 - marker.length)
  const labels = [...issue.labels, ...Array(98).fill({ name: "\udfff", ignored: 1 })]
  const input = { ...issue, title, body, labels, pull_request: undefined, get ignored() { throw Error("extra") } }
  const parse = (value: unknown) => feedbackApproval({ ...event, issue: value }, repo)
  const result = parse(Object.create(input))
  expect(result?.issue).toStrictEqual({ ...issue, title, body, labels: labels.map(({ name }) => ({ name })), pull_request: undefined })
  expect(Object.hasOwn(result?.issue ?? {}, "pull_request")).toBe(true)
  expect(Object.hasOwn(parse(issue)?.issue ?? {}, "pull_request")).toBe(false)
  expect(parse({ ...issue, body: body + "x" })).toBeUndefined()
  expect(parse({ ...issue, labels: issue.labels.concat(new Array(1)) })).toBeUndefined()
  for (const id of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "1", 1n]) {
    expect(feedbackApproval({ ...event, repository: { ...event.repository, id } }, repo)).toBeUndefined()
  }
  for (const fields of [{ action: "edited" }, { sender: { type: "Bot" } }, { label: issue.labels[1] }]) {
    expect(feedbackApproval({ ...event, ...fields }, repo)).toBeUndefined()
  }
})

test("approval visits nested getters in schema order after failures and skips oversized arrays", () => {
  const reads: string[] = []
  const trace = (value: object) => new Proxy(value, {
    get(target, key) { reads.push(String(key)); return Reflect.get(target, key) },
  })
  const invalid = trace({
    action: "other", label: trace(event.label ?? {}), sender: trace(event.sender), repository: trace(event.repository),
    issue: trace({ ...issue, labels: [trace({ name: null }), trace(issue.labels[1] ?? {})], title: trace({ length: 2 }) }),
  })
  expect(feedbackApproval(invalid, repo)).toBeUndefined()
  expect(reads).toEqual(["action", "label", "name", "sender", "type", "repository", "full_name", "id",
    "issue", "number", "html_url", "labels", "name", "name", "title", "length", "length", "body", "state", "pull_request"])
  const labels = Array(101)
  Object.defineProperty(labels, 0, { get() { throw Error("entry") } })
  expect(feedbackApproval({ ...event, issue: { ...issue, labels } }, repo)).toBeUndefined()
  labels.length = 100
  expect(() => feedbackApproval({ ...event, issue: { ...issue, labels } }, repo)).toThrow("entry")
})

test("lookup reads reset only for exhausted rate limits and cancels before headers", async () => {
  const approval = feedbackApproval(event, repo)
  if (!approval) throw new Error("expected approval")
  const fetchMock = spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"))
  try {
    const lookup = () => currentFeedbackApproval(repo, undefined, approval)
    expect(await lookup()).toEqual({ retryAfterMs: 2000 })
    for (const [status, expected] of [[503, 3000], [403, 60000], [429, 60000], [404, 0]]) {
      const reads: string[] = []
      const response = new Response(new ReadableStream({ cancel() { reads.push("cancel") } }), {
        status, headers: { "retry-after": "3", "x-ratelimit-remaining": "0", "x-ratelimit-reset": "bad" },
      })
      const get = response.headers.get.bind(response.headers)
      spyOn(response.headers, "get").mockImplementation(name => { reads.push(name); return get(name) })
      fetchMock.mockResolvedValueOnce(response)
      expect(await lookup()).toEqual(expected ? { status, retryAfterMs: expected } : "unavailable")
      expect(reads).toEqual(["cancel", "retry-after", ...(status === 503 ? [] : ["x-ratelimit-remaining"]),
        ...(status === 403 || status === 429 ? ["x-ratelimit-reset"] : [])])
    }
    fetchMock.mockResolvedValueOnce(Response.json(issue))
    expect(await lookup()).toBe("active")
    fetchMock.mockResolvedValueOnce(Response.json({ ...issue, pull_request: {} }))
    expect(await lookup()).toBe("stale")
    fetchMock.mockResolvedValueOnce(Response.json({ ...issue, title: "changed" }))
    expect(await lookup()).toBe("stale")
    fetchMock.mockResolvedValueOnce(new Response("invalid"))
    expect(await lookup()).toEqual({ retryAfterMs: 2000 })
  } finally { fetchMock.mockRestore() }
})

test("creation keeps mention escaping, request headers and unlabeled receipts", async () => {
  const report = { category: "bug", title: "@org", description: "a\r\nb\rc" } as const
  const digest = await feedbackFingerprint(report)
  expect(digest).toMatch(/^[a-f0-9]{64}$/)
  const post = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ ...issue, labels: [] }, { status: 201 }))
  try {
    expect(await createFeedbackIssue(repo, "fixture", report, digest)).toEqual({
      status: "created", receipt: { number: 7, url: issue.html_url, labeled: false },
    })
    const request = post.mock.calls[0]?.[0]
    if (!(request instanceof Request)) throw new Error("expected request")
    expect(request.headers.get("authorization")).toBe("Bearer fixture")
    expect(request.headers.get("x-github-api-version")).toBe("2022-11-28")
    expect(await request.json()).toEqual({
      title: "[Harness] ＠org", labels: ["harness-feedback"],
      body: `<!-- aboiteau-harness-feedback:v1 ${digest} -->\n\n**Category** bug\n\n    a\n    b\rc\n`,
    })
    const link = { number: issue.number, html_url: issue.html_url, labels: issue.labels }
    post.mockResolvedValueOnce(Response.json(link, { status: 201 }))
    expect(await createFeedbackIssue(repo, "fixture", report, digest)).toEqual({
      status: "created", receipt: { number: 7, url: issue.html_url, labeled: true },
    })
    post.mockResolvedValueOnce(Response.json({ ...link, labels: [{ name: 1 }] }, { status: 201 }))
    expect(await createFeedbackIssue(repo, "fixture", report, digest)).toEqual({ status: "unknown" })
  } finally { post.mockRestore() }
})
