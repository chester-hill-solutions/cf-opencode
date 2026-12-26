import { backend } from "../src/blood/backend"
import { wasm } from "../src/blood/runtime"
import { afterEach, describe, expect, test } from "bun:test"
import { PUBLICATION_KEY, readPublication, workspacePublishRoute, workspacePublishReviewedSelection, type WorkspacePublishDeps } from "../src/conversation/workspace-publish"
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
  const remote: { head: string | null; pull?: Record<string, unknown>; offline: boolean; comments: { id: number; body: string }[]; nextCommentID: number } =
    { head: null, offline: false, comments: [], nextCommentID: 40 }
  function renderComment(comment: { id: number; body: string }) {
    return { id: comment.id, html_url: `${repository}/issues/5#issuecomment-${comment.id}`, body: comment.body }
  }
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

  function remoteHeadResponse(url: URL): Response | undefined {
    if (!url.pathname.includes("/git/matching-refs/heads/")) return undefined
    expect(url.pathname).toEndWith(encodeURIComponent(binding.workingBranch))
    actions.push("read remote")
    return Response.json(remote.head ? [{ ref: `refs/heads/${binding.workingBranch}`, object: { type: "commit", sha: remote.head } }] : [])
  }

  type EvidenceOptions = { failEvidenceWrite?: boolean; loseEvidenceResponse?: boolean }

  async function evidenceWrite(request: Request, options: EvidenceOptions): Promise<Response> {
    if (request.method === "GET") {
      actions.push("list evidence")
      return Response.json(remote.comments.map(renderComment))
    }
    actions.push("write evidence")
    if (options.failEvidenceWrite) return Response.json({ message: "no" }, { status: 422 })
    const created = { id: ++remote.nextCommentID, body: String((await request.json() as { body: string }).body) }
    remote.comments.push(created)
    if (options.loseEvidenceResponse) throw new Error("evidence reply lost")
    return Response.json(renderComment(created), { status: 201 })
  }

  async function patchEvidence(request: Request, id: string, options: EvidenceOptions): Promise<Response> {
    actions.push("write evidence")
    if (options.failEvidenceWrite) return Response.json({ message: "no" }, { status: 422 })
    const found = remote.comments.find((comment) => comment.id === Number(id))
    if (!found) return Response.json({ message: "missing" }, { status: 404 })
    found.body = String((await request.json() as { body: string }).body)
    if (options.loseEvidenceResponse) throw new Error("evidence reply lost")
    return Response.json(renderComment(found))
  }

  async function evidenceResponse(request: Request, url: URL, options: EvidenceOptions): Promise<Response | undefined> {
    if (url.pathname === `/repos/${owner}/callcaster/issues/5/comments`) return evidenceWrite(request, options)
    const patch = /\/issues\/comments\/(\d+)$/.exec(url.pathname)
    return patch?.[1] && request.method === "PATCH" ? patchEvidence(request, patch[1], options) : undefined
  }

  function github(options: { loseDraftResponse?: boolean; moveAfterDraft?: boolean; loseEvidenceResponse?: boolean; failEvidenceWrite?: boolean } = {}) {
    globalThis.fetch = Object.assign(async (target: Request | string | URL, init?: RequestInit) => {
      const request = target instanceof Request ? target : new Request(String(target), init)
      const url = new URL(request.url)
      expect(url.origin).toBe("https://api.github.com")
      expect(request.headers.get("authorization")).toBe(`Bearer ${token}`)
      if (remote.offline) throw new Error("GitHub reply lost")
      const remoteResponse = remoteHeadResponse(url)
      if (remoteResponse) return remoteResponse
      const evidence = await evidenceResponse(request, url, options)
      if (evidence) return evidence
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
  return { actions, controlBodies, deps, github, push, remote, store, comments: remote.comments }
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

  test("rejects a publication selection and prior receipt if the binding changes during observation", async () => {
    const f = fixture()
    f.github()
    f.store.set(PUBLICATION_KEY, legacy)
    let current = binding
    const response = await status(f.deps({
      state: async () => ({ ...await f.deps().state(), workspaceRepository: current }),
      reviewHead: async () => {
        current = { ...binding, bindingID: otherID }
        return { commit: revision.commit, tree: revision.tree }
      },
    }))
    expect(response.status).toBe(409)
    expect(response.headers.get("cache-control")).toBe("no-store")
    expect(await response.json()).toEqual({ code: "WORKSPACE_REVIEW_BINDING_CHANGED", error: "The repository binding changed. Refresh Review before publishing." })
    expect(f.store.get(PUBLICATION_KEY)).toEqual(legacy)
    expect(f.controlBodies).toEqual([])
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

  test("publishes the server-resolved reviewed selection without copied revision arguments", async () => {
    const f = fixture()
    f.github()
    // Reviewed publish uses the default draft title; pre-seed the fake draft so
    // ensureDraftPullRequest finds it instead of asserting the explicit title.
    f.remote.pull = pull(headCommit)
    const response = await workspacePublishReviewedSelection(f.deps({ reviewHead: async () => ({ commit: headCommit, tree, observedAt: 1 }) }), otherID)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ publication: { requestID: otherID, commit: headCommit, pullRequest: legacy.pullRequest } })
    expect(f.controlBodies).toEqual([{ revision, token }])
  })

  test("refuses reviewed publish when no head is verified or GitHub is unreachable, without pushing", async () => {
    const f = fixture()
    f.github()
    await expectCode(await workspacePublishReviewedSelection(f.deps({ reviewHead: async () => null }), otherID), 409, "WORKSPACE_PUBLICATION_REVIEW_REQUIRED")
    const warm = f.deps({ reviewHead: async () => ({ commit: headCommit, tree, observedAt: 1 }) })
    f.remote.offline = true
    await expectCode(await workspacePublishReviewedSelection(warm, otherID), 409, "WORKSPACE_PUBLICATION_REVIEW_REQUIRED")
    expect(f.actions).not.toContain("push")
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

  test("keeps public selection and receipts readable without a usable GitHub publishing credential", async () => {
    const f = fixture()
    f.store.set(PUBLICATION_KEY, legacy)
    const reads: Request[] = []
    globalThis.fetch = Object.assign(async (target: Request | string | URL, init?: RequestInit) => {
      reads.push(target instanceof Request ? target : new Request(String(target), init))
      return new Response("001e# service=git-upload-pack\n00000000", {
        headers: { "content-type": "application/x-git-upload-pack-advertisement" },
      })
    }, { preconnect: originalFetch.preconnect })
    const deps = f.deps({ token: async () => undefined, reviewHead: async () => ({ commit: headCommit, tree }) })
    const observed = await status(deps)
    expect(await observed.json()).toEqual({ selection: revision, pending: null, publication: legacy, blocked: "GITHUB_CREDENTIAL_UNAVAILABLE" })
    expect(reads[0]?.headers.has("authorization")).toBe(false)
    expect(reads[0]?.method).toBe("GET")
    expect(await (await publish(deps, { requestID })).json()).toEqual({ publication: legacy })
    const refused = await publish(deps, { ...input, requestID: otherID })
    expect(refused.status).toBe(409)
    expect(await refused.json()).toMatchObject({ code: "GITHUB_CREDENTIAL_UNAVAILABLE", error: expect.stringContaining("operator") })
    expect(reads).toHaveLength(1)
    expect(f.actions).toEqual([])
  })

  test("rechecks busy and credential decisions on action, preserving unresolved work and allowing recovery", async () => {
    const f = fixture()
    f.github()
    let idle = false, connected = true
    const deps = f.deps({ idle: async () => idle, token: async () => connected ? token : undefined,
      reviewHead: async () => ({ commit: headCommit, tree }) })
    expect(await (await status(deps)).json()).toMatchObject({ blocked: "WORKSPACE_BUSY", selection: revision })
    await expectCode(await publish(deps), 409, "WORKSPACE_BUSY")
    idle = true
    expect(await (await status(deps)).json()).toEqual({ selection: revision, pending: null, publication: null })
    connected = false
    await expectCode(await publish(deps), 409, "GITHUB_CREDENTIAL_UNAVAILABLE")
    expect(f.store.size).toBe(0)
    connected = true
    await expectCode(await publish({ ...deps, useReadyControl: async () => new Response(null, { status: 503 }) }), 503, "WORKSPACE_PUBLICATION_PENDING")
    connected = false
    expect(await (await status(deps)).json()).toMatchObject({ blocked: "GITHUB_CREDENTIAL_UNAVAILABLE", pending: { requestID, revision } })
    await expectCode(await publish(deps, { requestID }), 409, "GITHUB_CREDENTIAL_UNAVAILABLE")
    expect(f.controlBodies).toHaveLength(0)
    connected = true
    expect(await (await publish(deps, { requestID })).json()).toMatchObject({ publication: { requestID } })
    expect(f.controlBodies).toHaveLength(1)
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
describe("reviewed publication evidence (R2-9.8b)", () => {
  type PublishBody = {
    publication: { requestID: string; commit: string }
    evidence?: { state: string; commit: string; tree: string; commentURL: string | null }
  }

  async function bodyOf(response: Response): Promise<PublishBody> {
    return await response.json() as PublishBody
  }
  function retainedCheck(input: { argv: string[]; commit?: string; tree?: string | null }) {
    return {
      requestID: "44444444-4444-4444-8444-444444444444",
      argv: input.argv,
      commit: input.commit ?? headCommit,
      tree: input.tree === undefined ? tree : input.tree,
      status: "completed" as const,
      comparison: "matches" as const,
      result: {
        outcome: "passed" as const, exitCode: 0, finishedAt: 1700000001000,
        provenance: "local_operator" as const, cleanup: "confirmed" as const,
      },
    }
  }

  test("delivers evidence bound to the exact publication revision", async () => {
    const f = fixture()
    f.github()
    const deps = f.deps({
      reviewChecks: async () => [
        retainedCheck({ argv: ["bun", "test", "matched"] }),
        retainedCheck({ argv: ["bun", "test", "other-tree"], tree: moved }),
        retainedCheck({ argv: ["bun", "test", "other-commit"], commit: moved }),
      ],
    })
    const response = await publish(deps)
    expect(response.status).toBe(200)
    const body = await bodyOf(response)
    expect(body.publication).toMatchObject({ requestID, commit: headCommit })
    expect(body.evidence).toEqual({
      state: "delivered", commit: headCommit, tree,
      commentURL: `${repository}/issues/5#issuecomment-41`,
    })
    expect(f.comments).toHaveLength(1)
    const evidenceBody = f.comments[0]?.body ?? ""
    expect(evidenceBody).toContain(`aboiteau-review-evidence:${requestID}:${headCommit}`)
    expect(evidenceBody).toContain("matched")
    expect(evidenceBody).not.toContain("other-tree")
    expect(evidenceBody).not.toContain("other-commit")
    expect(f.actions.filter((action) => action === "push")).toHaveLength(1)
    expect(f.actions.filter((action) => action === "create draft")).toHaveLength(1)
  })

  test("delivers an explicit unverified record when no retained check matches", async () => {
    const f = fixture()
    f.github()
    const response = await publish(f.deps({ reviewChecks: async () => [] }))
    expect((await bodyOf(response)).evidence?.state).toBe("delivered")
    expect(f.comments[0]?.body).toContain("No retained check matches this commit and tree.")
  })

  test("keeps the draft receipt when delivery fails and retries the same record", async () => {
    const f = fixture()
    f.github({ loseEvidenceResponse: true })
    const deps = f.deps({ reviewChecks: async () => [retainedCheck({ argv: ["bun", "test"] })] })
    const first = await publish(deps)
    expect(first.status).toBe(200)
    const firstBody = await bodyOf(first)
    expect(firstBody.publication).toMatchObject({ requestID, commit: headCommit })
    expect(firstBody.evidence?.state).toBe("failed")
    expect(f.comments).toHaveLength(1)
    f.github()
    const retry = await publish(deps, { requestID })
    expect(retry.status).toBe(200)
    const retryBody = await bodyOf(retry)
    expect(retryBody.evidence?.state).toBe("delivered")
    expect(f.comments).toHaveLength(1)
    expect(f.actions.filter((action) => action === "push")).toHaveLength(1)
    expect(f.actions.filter((action) => action === "create draft")).toHaveLength(1)
    expect(await readPublication(deps.storage)).toMatchObject({ requestID, commit: headCommit })
  })

  test("replays a delivered publication without new push, draft, or evidence calls", async () => {
    const f = fixture()
    f.github()
    const deps = f.deps({ reviewChecks: async () => [retainedCheck({ argv: ["bun", "test"] })] })
    expect((await bodyOf(await publish(deps))).evidence?.state).toBe("delivered")
    const calls = [...f.actions]
    const replay = await publish(deps, { requestID })
    expect(replay.status).toBe(200)
    expect((await bodyOf(replay)).evidence?.state).toBe("delivered")
    expect(f.actions).toEqual(calls)
    expect(f.comments).toHaveLength(1)
  })

  test("preserves historical evidence across a revised-head publication", async () => {
    const f = fixture()
    f.github()
    const deps = f.deps({ reviewChecks: async () => [retainedCheck({ argv: ["bun", "test", "first"] })] })
    expect((await bodyOf(await publish(deps))).evidence?.state).toBe("delivered")
    const historicalBody = f.comments[0]?.body ?? ""
    const revisedTree = "e".repeat(40)
    const revised = {
      requestID: otherID, title: "Reviewed draft",
      revision: { bindingID: binding.bindingID, base: baseCommit, commit: moved, tree: revisedTree, remoteHead: headCommit },
    }
    delete f.remote.pull
    const revisedDeps = f.deps({
      reviewChecks: async () => [retainedCheck({ argv: ["bun", "test", "revised"], commit: moved, tree: revisedTree })],
      useReadyControl: async () => { f.remote.head = moved; return Response.json({ commit: moved, pushed: true }) },
    })
    const second = await publish(revisedDeps, revised)
    expect(second.status).toBe(200)
    const secondBody = await bodyOf(second)
    expect(secondBody.evidence).toMatchObject({ state: "delivered", commit: moved, tree: revisedTree })
    expect(f.comments).toHaveLength(2)
    expect(f.comments[0]?.body).toBe(historicalBody)
    expect(f.comments[0]?.body).toContain(`aboiteau-review-evidence:${requestID}:${headCommit}`)
    expect(f.comments[1]?.body).toContain(`aboiteau-review-evidence:${otherID}:${moved}`)
    const statusBody = await bodyOf(await status(revisedDeps))
    expect(statusBody.evidence).toMatchObject({ state: "delivered", commit: moved, tree: revisedTree })
  })

  test("reports failed evidence on resume when no token is available", async () => {
    const f = fixture()
    f.github({ failEvidenceWrite: true })
    const checks = async () => [retainedCheck({ argv: ["bun", "test"] })]
    expect((await bodyOf(await publish(f.deps({ reviewChecks: checks })))).evidence?.state).toBe("failed")
    f.github()
    const calls = [...f.actions]
    const resume = await publish(f.deps({ token: async () => undefined, reviewChecks: checks }), { requestID })
    expect(resume.status).toBe(200)
    const body = await bodyOf(resume)
    expect(body.publication).toMatchObject({ requestID })
    expect(body.evidence?.state).toBe("failed")
    expect(f.actions).toEqual(calls)
    expect(f.comments).toHaveLength(0)
  })

  test("omits evidence without the retained-checks port", async () => {
    const f = fixture()
    f.github()
    const body = await bodyOf(await publish(f.deps()))
    expect(body.publication).toMatchObject({ requestID, commit: headCommit })
    expect("evidence" in body).toBe(false)
    expect(f.comments).toHaveLength(0)
    expect(f.actions).not.toContain("list evidence")
  })
})

test("publication access returns the original credential without retaining it in reusable memory", () => {
  const marker = crypto.randomUUID()
  const input = { idle: true, token: `  ${marker}  ` }
  expect(backend.workspacePublishPublicationAccess(input).token).toBe(input.token)
  expect(Buffer.from(wasm.memory.buffer).includes(marker)).toBe(false)
  expect(backend.workspacePublishPublicationAccess({ ...input, idle: false }).token).toBeNull()
  expect(Buffer.from(wasm.memory.buffer).includes(marker)).toBe(false)
  expect(backend.workspacePublishPublicationAccess({ ...input, token: "\ufeff\u00a0" }).token).toBeNull()
  expect(backend.workspacePublishPublicationAccess({ ...input, token: "\ud800" }).token).toBe("\ufffd")
})
