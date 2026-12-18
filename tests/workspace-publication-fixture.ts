import { expect } from "bun:test"
import { workspacePublishRoute, type WorkspacePublishDeps } from "../src/conversation/workspace-publish"
import type { ConversationState } from "../src/state"

export const owner = "chester-hill-solutions"
export const repository = `https://github.com/${owner}/callcaster`
export const baseCommit = "a".repeat(40)
export const headCommit = "b".repeat(40)
export const tree = "c".repeat(40)
export const moved = "d".repeat(40)
export const requestID = "11111111-1111-4111-8111-111111111111"
export const otherID = "33333333-3333-4333-8333-333333333333"
export const token = `gho_${"a".repeat(36)}`
export const binding = {
  schemaVersion: 1 as const,
  bindingID: "22222222-2222-4222-8222-222222222222",
  repository,
  baseBranch: "master",
  workingBranch: "aboiteau/task",
  status: "bound" as const,
  baseCommit,
}
export const revision = { bindingID: binding.bindingID, base: baseCommit, commit: headCommit, tree, remoteHead: null }
export const input = { requestID, revision, title: "Reviewed draft" }
export const legacy = {
  schemaVersion: 1, requestID, repository, branch: binding.workingBranch, baseBranch: binding.baseBranch,
  commit: headCommit, pullRequest: { number: 5, url: `${repository}/pull/5`, draft: true }, publishedAt: 1,
}

const originalFetch = globalThis.fetch
export function resetPublicationFetch(): void { globalThis.fetch = originalFetch }

export function fixture() {
  const store = new Map<string, unknown>()
  const actions: string[] = []
  const remote: { head: string | null; pull?: Record<string, unknown>; offline: boolean; history: Record<string, unknown>[]; comments: { id: number; body: string }[]; nextCommentID: number } =
    { head: null, offline: false, history: [], comments: [], nextCommentID: 40 }
  function renderComment(comment: { id: number; body: string }) {
    return { id: comment.id, html_url: `${repository}/issues/5#issuecomment-${comment.id}`, body: comment.body, user: { login: "fixture" } }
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

  type EvidenceOptions = {
    failEvidenceWrite?: boolean; loseEvidenceResponse?: boolean
    evidenceListStatus?: number; evidenceWriteStatus?: number; evidenceRateLimited?: boolean
  }

  function evidenceFailure(status: number, options: EvidenceOptions): Response {
    const headers = options.evidenceRateLimited ? { "retry-after": "60" } : undefined
    return Response.json({ message: "synthetic evidence failure" }, headers ? { status, headers } : { status })
  }

  async function evidenceWrite(request: Request, options: EvidenceOptions): Promise<Response> {
    if (request.method === "GET") {
      actions.push("list evidence")
      if (options.evidenceListStatus) return evidenceFailure(options.evidenceListStatus, options)
      return Response.json(remote.comments.map(renderComment))
    }
    actions.push("write evidence")
    if (options.failEvidenceWrite) return Response.json({ message: "no" }, { status: 422 })
    if (options.evidenceWriteStatus) return evidenceFailure(options.evidenceWriteStatus, options)
    const created = { id: ++remote.nextCommentID, body: String((await request.json() as { body: string }).body) }
    remote.comments.push(created)
    if (options.loseEvidenceResponse) throw new Error("evidence reply lost")
    return Response.json(renderComment(created), { status: 201 })
  }

  async function patchEvidence(request: Request, id: string, options: EvidenceOptions): Promise<Response> {
    actions.push("write evidence")
    if (options.failEvidenceWrite) return Response.json({ message: "no" }, { status: 422 })
    if (options.evidenceWriteStatus) return evidenceFailure(options.evidenceWriteStatus, options)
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

  type LookupOptions = { failDraftLookup?: boolean; disconnectAfterMatch?: boolean; moveDuringDraftHistory?: boolean }

  function findDraft(url: URL, options: LookupOptions) {
    actions.push("find draft")
    if (options.failDraftLookup) return new Response(null, { status: 503 })
    if (options.disconnectAfterMatch && remote.pull) remote.offline = true
    expect(url.searchParams.get("head")).toBe(`${owner}:${binding.workingBranch}`)
    const known = remote.pull ? [remote.pull] : []
    if (url.searchParams.get("state") !== "all") return Response.json(known)
    if (options.moveDuringDraftHistory) remote.head = moved
    return Response.json([...known, ...remote.history])
  }

  function github(options: LookupOptions & {
    rejectDraft?: 403 | 422; expectedTitle?: string; expectedBody?: string; loseDraftResponse?: boolean; moveAfterDraft?: boolean
    loseEvidenceResponse?: boolean; failEvidenceWrite?: boolean
    evidenceListStatus?: number; evidenceWriteStatus?: number; evidenceRateLimited?: boolean
  } = {}) {
    const expectedMetadata = {
      title: options.expectedTitle ?? input.title,
      ...(options.expectedBody === undefined ? {} : { body: options.expectedBody }),
    }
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
      if (request.method === "GET") return findDraft(url, options)
      actions.push("create draft")
      expect(await request.json()).toMatchObject({ ...expectedMetadata, head: binding.workingBranch, base: binding.baseBranch, draft: true })
      if (!remote.head) throw new Error("Draft creation requires a pushed branch")
      if (options.rejectDraft) return Response.json({ message: "synthetic provider diagnostic" }, { status: options.rejectDraft })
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

export function pull(commit: string, base = binding.baseBranch) {
  const repo = { full_name: `${owner}/callcaster` }
  return {
    number: 5, html_url: `${repository}/pull/5`, draft: true, state: "open",
    head: { sha: commit, ref: binding.workingBranch, repo }, base: { ref: base, repo },
  }
}

export function publish(deps: WorkspacePublishDeps, body: unknown = input) {
  return workspacePublishRoute(new Request("https://conversation/workspace/publish", {
    method: "POST", body: JSON.stringify(body),
  }), deps)
}

export function status(deps: WorkspacePublishDeps) {
  return workspacePublishRoute(new Request("https://conversation/workspace/publish"), deps)
}

export async function expectCode(response: Response, status: number, code: string, details: Record<string, unknown> = {}) {
  expect(response.status).toBe(status)
  expect(await response.json()).toMatchObject({ code, ...details })
}

export const missingDraftGuidance = {
  requestID, error: expect.stringMatching(/closed, merged or missing.*same request ID.*matching pull request is open/i),
}

export function reboundDeps(f: ReturnType<typeof fixture>, bindingID: string) {
  return f.deps({ state: async () => ({
    ...await f.deps().state(), workspaceRepository: { ...binding, bindingID },
  }) })
}

export async function rollJournal(deps: WorkspacePublishDeps, bindingID = binding.bindingID) {
  for (let index = 0; index < 8; index++) {
    const next = { ...input, requestID: crypto.randomUUID(), revision: { ...revision, bindingID, remoteHead: headCommit } }
    expect((await publish(deps, next)).status).toBe(200)
  }
  const journal = await deps.storage.get<unknown[]>("workspacePublicationJournal")
  expect(journal).toHaveLength(8)
  return structuredClone(journal)
}

