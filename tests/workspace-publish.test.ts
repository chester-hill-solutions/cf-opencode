import { afterEach, describe, expect, test } from "bun:test"
import { PUBLICATION_KEY, readPublication, workspacePublishRoute, type WorkspacePublishDeps } from "../src/conversation/workspace-publish"
import type { ConversationState } from "../src/state"

const owner = "chester-hill-solutions"
const repository = `https://github.com/${owner}/callcaster`
const baseCommit = "a".repeat(40)
const headCommit = "b".repeat(40)
const tree = "c".repeat(40)
const moved = "d".repeat(40)
const requestID = "11111111-1111-4111-8111-111111111111"
const otherID = "33333333-3333-4333-8333-333333333333"
const token = `gho_${"a".repeat(36)}`
const binding = {
  schemaVersion: 1 as const,
  bindingID: "22222222-2222-4222-8222-222222222222",
  repository,
  baseBranch: "master",
  workingBranch: "aboiteau/task",
  status: "bound" as const,
  baseCommit,
}
const revision = { bindingID: binding.bindingID, base: baseCommit, commit: headCommit, tree, remoteHead: null }
const input = { requestID, revision, title: "Reviewed draft" }
const legacy = {
  schemaVersion: 1, requestID, repository, branch: binding.workingBranch, baseBranch: binding.baseBranch,
  commit: headCommit, pullRequest: { number: 5, url: `${repository}/pull/5`, draft: true }, publishedAt: 1,
}

const originalFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = originalFetch })

function fixture() {
  const store = new Map<string, unknown>()
  const actions: string[] = []
  const remote: { head: string | null; pull?: Record<string, unknown>; offline: boolean } = { head: null, offline: false }
  const controlBodies: unknown[] = []
  const push = async (init: RequestInit) => {
    actions.push("push")
    expect(init.method).toBe("POST")
    controlBodies.push(JSON.parse(String(init.body)))
    remote.head = headCommit
    return Response.json({ commit: headCommit, pushed: true })
  }
  const deps = (overrides: Partial<WorkspacePublishDeps> = {}): WorkspacePublishDeps => ({
    state: async () => ({ phase: "idle", workspaceRepository: binding }) as unknown as ConversationState,
    storage: {
      get: async <T>(key: string) => store.get(key) as T | undefined,
      put: async (key: string, entry: unknown) => { store.set(key, entry) },
    },
    withLock: (task) => task(),
    idle: async () => true,
    useReadyControl: push,
    token: async () => token,
    now: () => 1_700_000_000_000,
    ...overrides,
  })

  function github(options: { loseDraftResponse?: boolean; moveAfterDraft?: boolean } = {}) {
    globalThis.fetch = Object.assign(async (target: Request | string | URL, init?: RequestInit) => {
      const request = target instanceof Request ? target : new Request(String(target), init)
      const url = new URL(request.url)
      expect(url.origin).toBe("https://api.github.com")
      expect(request.headers.get("authorization")).toBe(`Bearer ${token}`)
      if (remote.offline) throw new Error("GitHub reply lost")
      if (url.pathname.includes("/git/matching-refs/heads/")) {
        expect(url.pathname).toEndWith(encodeURIComponent(binding.workingBranch))
        actions.push("read remote")
        return Response.json(remote.head ? [{ ref: `refs/heads/${binding.workingBranch}`, object: { type: "commit", sha: remote.head } }] : [])
      }
      expect(url.pathname).toBe(`/repos/${owner}/callcaster/pulls`)
      if (request.method === "GET") {
        actions.push("find draft")
        expect(url.searchParams.get("head")).toBe(`${owner}:${binding.workingBranch}`)
        return Response.json(remote.pull ? [remote.pull] : [])
      }
      actions.push("create draft")
      expect(await request.json()).toMatchObject({ title: input.title, head: binding.workingBranch, base: binding.baseBranch, draft: true })
      if (!remote.head) throw new Error("Draft creation requires a pushed branch")
      remote.pull = pull(remote.head)
      if (options.loseDraftResponse) {
        remote.offline = true
        throw new Error("lost draft creation response")
      }
      if (options.moveAfterDraft) remote.head = moved
      return Response.json(remote.pull, { status: 201 })
    }, { preconnect: originalFetch.preconnect })
  }
  return { actions, controlBodies, deps, github, push, remote, store }
}

function pull(commit: string, base = binding.baseBranch) {
  const repo = { full_name: `${owner}/callcaster` }
  return {
    number: 5, html_url: `${repository}/pull/5`, draft: true,
    head: { sha: commit, ref: binding.workingBranch, repo }, base: { ref: base, repo },
  }
}

function publish(deps: WorkspacePublishDeps, body: unknown = input) {
  return workspacePublishRoute(new Request("https://conversation/workspace/publish", {
    method: "POST", body: JSON.stringify(body),
  }), deps)
}

function status(deps: WorkspacePublishDeps) {
  return workspacePublishRoute(new Request("https://conversation/workspace/publish"), deps)
}

async function expectCode(response: Response, status: number, code: string) {
  expect(response.status).toBe(status)
  expect(await response.json()).toMatchObject({ code })
}

describe("reviewed workspace publish route", () => {
  test("reads publication status without preparing a cold checkout or accepting work", async () => {
    const f = fixture()
    f.github()
    expect(await (await status(f.deps())).json()).toEqual({ selection: null, pending: null, publication: null })
    expect(f.actions).toEqual([])
    const warm = f.deps({ reviewHead: async () => ({ commit: revision.commit, tree: revision.tree }) })
    expect(await (await status(warm)).json()).toEqual({ selection: revision, pending: null, publication: null })
    expect(f.actions).toEqual(["read remote"])
    expect(f.store.size).toBe(0)
  })

  test("sends the frozen revision to explicit runtime preparation and records the draft at that commit", async () => {
    const f = fixture()
    f.github()
    const response = await publish(f.deps({ useReadyControl: async init => {
      expect(await (await status(f.deps())).json()).toMatchObject({ pending: { requestID, revision }, publication: null })
      f.actions.push("prepare cold checkout")
      return f.push(init)
    } }))
    expect(response.status).toBe(200)
    const body: unknown = await response.json()
    expect(body).toMatchObject({ publication: { requestID, commit: headCommit, pullRequest: legacy.pullRequest } })
    expect(f.controlBodies).toEqual([{ revision, token }])
    expect(f.actions.indexOf("prepare cold checkout")).toBeLessThan(f.actions.indexOf("push"))
    expect(f.actions.indexOf("push")).toBeLessThan(f.actions.indexOf("create draft"))
    expect(await readPublication(f.deps().storage)).toMatchObject({ requestID, commit: headCommit })
  })

  test("replays a completed request without touching GitHub or the runtime and rejects altered input", async () => {
    const f = fixture()
    f.github()
    const first = await publish(f.deps())
    expect(first.status).toBe(200)
    const expected: unknown = await first.json()
    const actions = [...f.actions]
    expect(await (await publish(f.deps({ idle: async () => false }))).json()).toEqual(expected)
    for (const altered of [
      { ...input, title: "Different title" },
      { ...input, body: "Different body" },
      { ...input, revision: { ...revision, tree: moved } },
    ]) {
      await expectCode(await publish(f.deps(), altered), 409, "WORKSPACE_PUBLICATION_CONFLICT")
    }
    expect(f.actions).toEqual(actions)
  })

  test("allows authorized legacy receipt replay and requires reviewed identity for any new request", async () => {
    const f = fixture()
    f.github()
    await expectCode(await publish(f.deps(), { requestID }), 409, "WORKSPACE_PUBLICATION_REVIEW_REQUIRED")
    f.store.set(PUBLICATION_KEY, legacy)
    const response = await publish(f.deps({ idle: async () => false }), { requestID })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ publication: legacy })
    expect(await (await publish(f.deps(), { requestID, title: "Original legacy title", body: "Original note" })).json()).toEqual({ publication: legacy })
    await expectCode(await publish(f.deps(), { requestID: otherID }), 409, "WORKSPACE_PUBLICATION_REVIEW_REQUIRED")
    expect(f.actions).toEqual([])
  })

  test("refuses busy, unbound and credentialless requests before runtime or remote access", async () => {
    const f = fixture()
    f.github()
    await expectCode(await publish(f.deps({ idle: async () => false })), 409, "WORKSPACE_BUSY")
    const unbound = f.deps({ state: async () => ({ phase: "idle" }) as unknown as ConversationState })
    await expectCode(await publish(unbound), 409, "WORKSPACE_NOT_BOUND")
    await expectCode(await publish(f.deps({ token: async () => undefined })), 409, "GITHUB_CREDENTIAL_UNAVAILABLE")
    expect(f.actions).toEqual([])
  })

  test("refuses stale binding or remote and leaves GitHub drafts untouched", async () => {
    const f = fixture()
    f.github()
    await expectCode(await publish(f.deps(), { ...input, revision: { ...revision, bindingID: otherID } }), 409, "WORKSPACE_PUBLICATION_STALE")
    expect(f.actions).toEqual([])
    f.remote.head = moved
    await expectCode(await publish(f.deps()), 409, "WORKSPACE_PUBLICATION_STALE")
    expect(f.actions).toEqual(["read remote"])
  })

  test("never creates a draft when the trusted runtime refuses the reviewed checkout", async () => {
    const f = fixture()
    f.github()
    const response = await publish(f.deps({ useReadyControl: async () => Response.json({ code: "WORKSPACE_PUBLICATION_STALE" }, { status: 409 }) }))
    expect(response.status).toBe(409)
    expect(f.actions).not.toContain("create draft")
    expect(f.remote.head).toBeNull()
    expect(await readPublication(f.deps().storage)).toBeNull()
  })

  test("keeps an unsupported runtime retryable without treating an independent branch creation as its own", async () => {
    const f = fixture()
    f.github()
    const legacyRuntime = f.deps({ useReadyControl: async () => new Response("not found", { status: 404 }) })
    const refused = await publish(legacyRuntime)
    expect(refused.status).toBe(503)
    expect(await refused.json()).toMatchObject({ code: "WORKSPACE_PUBLICATION_PENDING", requestID, error: expect.stringContaining("Upgrade the runtime") })
    f.remote.head = revision.commit
    const stale = await publish(f.deps(), { requestID })
    expect(stale.status).toBe(409)
    expect(await stale.json()).toMatchObject({ code: "WORKSPACE_PUBLICATION_STALE", requestID })
    expect(f.actions.every(action => action === "read remote")).toBe(true)
    expect(await readPublication(f.deps().storage)).toBeNull()
  })

  test("recovers a lost push acknowledgement across route restart without another push", async () => {
    const f = fixture()
    f.github()
    const first = await publish(f.deps({ useReadyControl: async init => {
      await f.push(init)
      f.remote.offline = true
      throw new Error("lost push acknowledgement")
    } }))
    expect(first.status).toBe(503)
    expect(await first.json()).toMatchObject({ code: "WORKSPACE_PUBLICATION_PENDING", requestID })
    expect(f.actions).not.toContain("create draft")
    expect(await readPublication(f.deps().storage)).toBeNull()
    await expectCode(await publish(f.deps(), { ...input, title: "Changed while pending" }), 409, "WORKSPACE_PUBLICATION_CONFLICT")
    expect(await (await publish(f.deps(), { ...input, requestID: otherID })).json()).toMatchObject({ code: "WORKSPACE_PUBLICATION_PENDING", requestID })

    f.remote.offline = false
    const recovered = await publish(f.deps(), { requestID })
    expect(recovered.status).toBe(200)
    expect(await recovered.json()).toMatchObject({ publication: { requestID, commit: headCommit, pullRequest: legacy.pullRequest } })
    expect(f.actions.filter(action => action === "push")).toHaveLength(1)
    expect(f.actions.filter(action => action === "create draft")).toHaveLength(1)
  })

  test("recovers lost draft creation by matching the exact remote pull without recreating it", async () => {
    const f = fixture()
    f.github({ loseDraftResponse: true })
    const first = await publish(f.deps())
    expect(first.status).toBe(503)
    expect(await first.json()).toMatchObject({ code: "WORKSPACE_PUBLICATION_PENDING", requestID })
    f.remote.offline = false
    const recovered = await publish(f.deps())
    expect(recovered.status).toBe(200)
    expect(await recovered.json()).toMatchObject({ publication: { requestID, commit: headCommit } })
    expect(f.actions.filter(action => action === "push")).toHaveLength(1)
    expect(f.actions.filter(action => action === "create draft")).toHaveLength(1)
  })

  test("never reports a receipt after draft creation if the working branch moved independently", async () => {
    const f = fixture()
    f.github({ loseDraftResponse: true })
    expect((await publish(f.deps())).status).toBe(503)
    f.remote.offline = false
    f.remote.head = moved
    await expectCode(await publish(f.deps()), 409, "WORKSPACE_PUBLICATION_STALE")
    expect(f.actions.filter(action => action === "push")).toHaveLength(1)
    expect(f.actions.filter(action => action === "create draft")).toHaveLength(1)
    expect(await readPublication(f.deps().storage)).toBeNull()
  })

  test("reports the verified pull request effect when the remote changes before the final receipt", async () => {
    const f = fixture()
    f.github({ moveAfterDraft: true })
    const response = await publish(f.deps())
    expect(response.status).toBe(409)
    const stale = await response.json()
    expect(stale).toMatchObject({ code: "WORKSPACE_PUBLICATION_STALE", requestID, effect: "pull_request_verified" })
    const calls = [...f.actions]
    const replay = await publish(f.deps(), { requestID })
    expect(await replay.json()).toEqual(stale)
    expect(f.actions).toEqual(calls)
    expect(await readPublication(f.deps().storage)).toBeNull()
  })

  test("rejects malformed input without touching the workspace", async () => {
    const f = fixture()
    f.github()
    await expectCode(await publish(f.deps(), { requestID: "nope" }), 400, "INVALID_PUBLICATION")
    expect(f.actions).toEqual([])
  })
})
