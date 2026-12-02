import { describe, expect, test } from "bun:test"
import {
  ensureDraftPullRequest,
  parsePublicationRequest,
  parsePublicationReceipt,
  readWorkspaceRemoteHead,
  repositoryIdentity,
  WorkspacePublicationError,
} from "../src/workspace-publication"

const repository = "https://github.com/chester-hill-solutions/callcaster"
const token = `gho_${"a".repeat(36)}`
const requestID = "11111111-1111-4111-8111-111111111111"
const revision = {
  bindingID: "22222222-2222-4222-8222-222222222222",
  base: "a".repeat(40), commit: "b".repeat(40), tree: "c".repeat(40), remoteHead: null,
}

function json(value: unknown, status = 200): Response {
  return Response.json(value, { status })
}

describe("publication metadata", () => {
  test("reads the reviewed revision and still parses retained legacy replay requests", () => {
    expect(parsePublicationRequest({ requestID, revision })).toEqual({ requestID, revision })
    expect(parsePublicationRequest({ requestID })).toEqual({ requestID })
  })

  test("rejects malformed revisions and unknown or oversized fields", () => {
    for (const bad of [
      {},
      { requestID: "not-a-uuid" },
      { requestID, extra: true },
      { requestID, title: "" },
      { requestID, title: "x".repeat(201) },
      { requestID, revision: { ...revision, remoteHead: undefined } },
      { requestID, revision: { ...revision, remoteHead: "" } },
      { requestID, revision: { ...revision, bindingID: "unknown" } },
      { requestID, revision: { ...revision, tree: "short" } },
      { requestID, revision: { ...revision, selectedAt: 1 } },
    ]) {
      expect(() => parsePublicationRequest(bad)).toThrow(WorkspacePublicationError)
    }
  })

  test("round-trips a receipt and refuses one that names another repository", () => {
    const receipt = {
      schemaVersion: 1 as const,
      requestID: "11111111-1111-4111-8111-111111111111",
      repository,
      branch: "aboiteau/task",
      baseBranch: "master",
      commit: "a".repeat(40),
      pullRequest: { number: 12, url: "https://github.com/o/r/pull/12", draft: true },
      publishedAt: 1,
    }
    expect(parsePublicationReceipt(receipt)).toEqual(receipt)
    expect(() => parsePublicationReceipt({ ...receipt, commit: "short" })).toThrow()
    expect(() => parsePublicationReceipt({ ...receipt, pullRequest: { ...receipt.pullRequest, url: "http://example.com" } })).toThrow()
  })

  test("reads owner and repository from a canonical URL only", () => {
    expect(repositoryIdentity(repository)).toEqual({ owner: "chester-hill-solutions", repo: "callcaster" })
    expect(() => repositoryIdentity("https://github.com/owner")).toThrow(WorkspacePublicationError)
  })
})

describe("draft pull request", () => {
  test("returns the open pull request instead of opening a second one", async () => {
    const calls: string[] = []
    const fetcher = (async (input: Request | string | URL) => {
      calls.push(String(input))
      return json([{ number: 7, html_url: "https://github.com/o/r/pull/7", draft: true }])
    }) as typeof fetch
    const pull = await ensureDraftPullRequest({ repository, branch: "aboiteau/task", baseBranch: "master", title: "t", body: "b", token, fetcher })
    expect(pull).toEqual({ number: 7, url: "https://github.com/o/r/pull/7", draft: true })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain("head=chester-hill-solutions%3Aaboiteau%2Ftask")
  })

  test("opens a draft when none exists, with the bound base", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = []
    const fetcher = (async (input: Request | string | URL, init?: RequestInit) => {
      requests.push({ url: String(input), init })
      return requests.length === 1 ? json([]) : json({ number: 9, html_url: "https://github.com/o/r/pull/9", draft: true }, 201)
    }) as typeof fetch
    const pull = await ensureDraftPullRequest({ repository, branch: "aboiteau/task", baseBranch: "master", title: "Title", body: "Body", token, fetcher })
    expect(pull.number).toBe(9)
    expect(requests).toHaveLength(2)
    const create = requests[1]
    expect(JSON.parse(String(create?.init?.body))).toEqual({
      title: "Title", head: "aboiteau/task", base: "master", draft: true, body: "Body",
    })
    expect(new Headers(create?.init?.headers).get("authorization")).toBe(`Bearer ${token}`)
  })

  test("reconciles a create that raced another attempt", async () => {
    let lookups = 0
    const fetcher = (async (input: Request | string | URL, init?: RequestInit) => {
      if (init?.method === "POST") return json({ message: "A pull request already exists" }, 422)
      lookups++
      return lookups === 1 ? json([]) : json([{ number: 3, html_url: "https://github.com/o/r/pull/3", draft: true }])
    }) as typeof fetch
    const pull = await ensureDraftPullRequest({ repository, branch: "b", baseBranch: "main", title: "t", body: "b", token, fetcher })
    expect(pull.number).toBe(3)
    expect(lookups).toBe(2)
  })

  test("refuses a malformed GitHub answer", async () => {
    const fetcher = (async () => json({ message: "nope" }, 403)) as unknown as typeof fetch
    await expect(ensureDraftPullRequest({ repository, branch: "b", baseBranch: "main", title: "t", body: "b", token, fetcher }))
      .rejects.toBeInstanceOf(WorkspacePublicationError)
  })

  test("requires a reviewed draft's head commit and both bound repository refs", async () => {
    const fullName = new URL(repository).pathname.slice(1)
    const ref = { full_name: fullName }, branch = "aboiteau/task", baseBranch = "master"
    const pull = {
      number: 7, html_url: `${repository}/pull/7`, draft: true,
      head: { sha: revision.commit, ref: branch, repo: ref }, base: { ref: baseBranch, repo: ref },
    }
    const input = { repository, branch, baseBranch, title: "t", body: "b", token, commit: revision.commit }
    const exact = (async (target: URL | Request | string) => {
      expect(new URL(String(target)).searchParams.get("base")).toBe(baseBranch)
      return json([pull])
    }) as typeof fetch
    expect(await ensureDraftPullRequest({ ...input, fetcher: exact })).toMatchObject({ number: 7, draft: true })
    for (const wrong of [
      { ...pull, head: { ...pull.head, sha: revision.base } },
      { ...pull, head: { ...pull.head, ref: "another-branch" } },
      { ...pull, head: { ...pull.head, repo: { full_name: "another/repository" } } },
      { ...pull, base: { ...pull.base, ref: "another-branch" } },
      { ...pull, base: { ...pull.base, repo: { full_name: "another/repository" } } },
    ]) {
      const fetcher = (async () => json([wrong])) as unknown as typeof fetch
      await expect(ensureDraftPullRequest({ ...input, fetcher })).rejects.toBeInstanceOf(WorkspacePublicationError)
    }
  })
})

describe("remote working branch", () => {
  const branch = "aboiteau/task"
  const sha = "a".repeat(40)
  const reference = { ref: `refs/heads/${branch}`, object: { type: "commit", sha } }
  const longer = { ...reference, ref: `${reference.ref}-later` }

  function advertised(...refs: string[]) {
    const packet = (line: string) => (4 + new TextEncoder().encode(line).length).toString(16).padStart(4, "0") + line
    return "001e# service=git-upload-pack\n0000" + packet(`${sha} HEAD\0multi_ack\n`) +
      refs.map(ref => packet(`${sha} ${ref}\n`)).join("") + "0000"
  }
  const gitReply = (body: string) => new Response(body, { headers: { "content-type": "application/x-git-upload-pack-advertisement" } })

  test("reads the exact slash-named ref with the configured credential", async () => {
    const fetcher = (async (url: Request | string | URL, init?: RequestInit) => {
      expect(String(url)).toBe("https://api.github.com/repos/chester-hill-solutions/callcaster/git/matching-refs/heads/aboiteau%2Ftask")
      expect(init?.method).toBe("GET")
      expect(init?.redirect).toBe("manual")
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${token}`)
      expect(new Headers(init?.headers).get("cache-control")).toBe("no-cache")
      return json([longer, reference])
    }) as typeof fetch
    expect(await readWorkspaceRemoteHead({ repository, branch, token, fetcher })).toBe(sha)
  })

  test("reads the exact public Git ref and confirms absence even when a longer ref shares its prefix", async () => {
    const fetcher = (body: string) => (async (url: Request | string | URL, init?: RequestInit) => {
      expect(String(url)).toBe("https://github.com/chester-hill-solutions/callcaster.git/info/refs?service=git-upload-pack")
      expect(new Headers(init?.headers).has("authorization")).toBe(false)
      expect(init?.redirect).toBe("manual")
      return gitReply(body)
    }) as typeof fetch
    expect(await readWorkspaceRemoteHead({ repository, branch, fetcher: fetcher(advertised("refs/heads/café", longer.ref, reference.ref)) })).toBe(sha)
    expect(await readWorkspaceRemoteHead({ repository, branch, fetcher: fetcher(advertised(longer.ref)) })).toBeNull()
  })

  test("refuses truncated, duplicate, oversized and non-Git public advertisements", async () => {
    for (const response of [
      gitReply(advertised(reference.ref).slice(0, -4)), gitReply(advertised(reference.ref, reference.ref)),
      gitReply(advertised(reference.ref) + "x".repeat(512 * 1024)), gitReply("no service marker"), json([], 404),
    ]) {
      const fetcher = (async () => response) as unknown as typeof fetch
      await expect(readWorkspaceRemoteHead({ repository, branch, fetcher })).rejects.toBeInstanceOf(WorkspacePublicationError)
    }
  })

  test("refuses inaccessible, incomplete and malformed lookups", async () => {
    for (const response of [
      json([], 404), json([], 403), json([], 206),
      Response.json([], { headers: { link: '<https://api.github.com/test?page=2>; rel="next"' } }),
      json({ ref: reference }), json([reference, reference]),
      json([{ ...reference, ref: "refs/heads/another" }]),
      json([{ ...reference, object: { type: "tag", sha } }]),
      json([{ ...reference, object: { type: "commit", sha: "short" } }]),
    ]) {
      const fetcher = (async () => response) as unknown as typeof fetch
      await expect(readWorkspaceRemoteHead({ repository, branch, token, fetcher })).rejects.toBeInstanceOf(WorkspacePublicationError)
    }
  })
})
