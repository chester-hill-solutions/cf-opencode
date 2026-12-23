import { backend } from "./blood/backend"
import { readPublicGitHead } from "./public-git-refs"
import type { WorkspaceRevisionSelection } from "./workspace-revision"
import {
  invalidPublication as invalid, PUBLICATION_PULL_URL as PULL_URL, publicationInteger as integerField,
  publicationString as stringField, WorkspacePublicationError, type PullRequest,
} from "./workspace-publication-contract"

export { parsePublicationReceipt, WorkspacePublicationError, type PublicationReceipt, type PullRequest } from "./workspace-publication-contract"

/**
 * Draft pull-request publication for a bound workspace repository.
 *
 * The checkout stays in the container; the Durable Object owns the record so a
 * lost response or a restart reconciles instead of opening a second pull
 * request. The GitHub token is read per call and never stored here.
 */

export interface PublicationRequest {
  requestID: string
  revision?: WorkspaceRevisionSelection
  title?: string
  body?: string
}

/** A publish request. `requestID` makes a retry the same publication.
 * Validation runs in blood/backend/workspace_publication.blood. */
export function parsePublicationRequest(value: unknown): PublicationRequest {
  const result = backend.parsePublicationRequest(value)
  if (!result.ok || result.requestID === undefined) {
    throw new WorkspacePublicationError("INVALID_PUBLICATION", result.message)
  }
  const request: PublicationRequest = { requestID: result.requestID }
  if (result.revision !== undefined) request.revision = result.revision
  if (result.title !== undefined) request.title = result.title
  if (result.body !== undefined) request.body = result.body
  return request
}

/** `owner/repo` from a canonical GitHub URL; the binding already validated it. */
export function repositoryIdentity(repository: string): { owner: string; repo: string } {
  const result = backend.publicationRepositoryIdentity(repository)
  if (!result.ok) throw new WorkspacePublicationError("INVALID_PUBLICATION", result.message)
  return { owner: result.owner, repo: result.repo }
}

interface PullLookup {
  fetcher: typeof fetch
  token: string
  owner: string
  repo: string
  branch: string
  expected?: { commit: string; baseBranch: string }
}

function githubPull(value: unknown, lookup: PullLookup): PullRequest {
  const result = backend.githubPull({ pull: value, owner: lookup.owner, repo: lookup.repo, branch: lookup.branch, expected: lookup.expected })
  if (!result.ok) throw new WorkspacePublicationError("GITHUB_UNAVAILABLE", result.message)
  return { number: result.number, url: result.url, draft: result.draft }
}

async function github(fetcher: typeof fetch, token: string | undefined, path: string, init: RequestInit = {}): Promise<Response> {
  return fetcher(`https://api.github.com${path}`, {
    ...init,
    headers: {
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "aboiteau",
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      ...init.headers,
    },
    signal: AbortSignal.timeout(20_000),
    redirect: "manual",
  })
}

function unexpectedReferences(): WorkspacePublicationError {
  return new WorkspacePublicationError("GITHUB_UNAVAILABLE", "GitHub returned an unexpected branch reference result.")
}

function matchingBranch(matches: unknown, branch: string): string | null {
  const result = backend.matchingBranch(matches, branch)
  if (!result.ok) throw unexpectedReferences()
  return result.present ? result.sha : null
}

/** Read the exact working ref. Public Git transport avoids the shared anonymous REST quota. */
export async function readWorkspaceRemoteHead(input: {
  repository: string
  branch: string
  token?: string
  fetcher?: typeof fetch
}): Promise<string | null> {
  const { owner, repo } = repositoryIdentity(input.repository)
  const fetcher = input.fetcher ?? fetch
  if (input.token === undefined) {
    try { return await readPublicGitHead({ owner, repo, branch: input.branch }, fetcher) }
    catch { throw unexpectedReferences() }
  }
  const response = await github(fetcher, input.token,
    `/repos/${owner}/${repo}/git/matching-refs/heads/${encodeURIComponent(input.branch)}`,
    { method: "GET", headers: { "cache-control": "no-cache" } })
  if (response.status !== 200 || response.headers.has("link")) {
    await response.body?.cancel().catch(() => {})
    throw new WorkspacePublicationError("GITHUB_UNAVAILABLE", `GitHub branch reference lookup failed (${response.status}).`)
  }
  return matchingBranch(await response.json().catch(() => undefined), input.branch)
}

async function openPullRequest(input: PullLookup): Promise<PullRequest | undefined> {
  const query = new URLSearchParams({ head: `${input.owner}:${input.branch}`, state: "open", per_page: "1" })
  if (input.expected) query.set("base", input.expected.baseBranch)
  const response = await github(input.fetcher, input.token, `/repos/${input.owner}/${input.repo}/pulls?${query}`)
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new WorkspacePublicationError("GITHUB_UNAVAILABLE", `GitHub pull request lookup failed (${response.status}).`)
  }
  const found: unknown = await response.json().catch(() => undefined)
  if (!Array.isArray(found)) {
    throw new WorkspacePublicationError("GITHUB_UNAVAILABLE", "GitHub returned an unexpected lookup result.")
  }
  return found.length === 0 ? undefined : githubPull(found[0], input)
}

/**
 * Return the open pull request for `branch`, or open a draft one.
 *
 * GitHub rejects a second pull request for the same head, so a retry after a
 * lost response looks up the existing one instead of failing.
 */
export async function ensureDraftPullRequest(input: {
  repository: string
  branch: string
  baseBranch: string
  title: string
  body: string
  token: string
  commit?: string
  fetcher?: typeof fetch
}): Promise<PullRequest> {
  const fetcher = input.fetcher ?? fetch
  const { owner, repo } = repositoryIdentity(input.repository)
  const expected = input.commit ? { commit: input.commit, baseBranch: input.baseBranch } : undefined
  const lookup: PullLookup = { fetcher, token: input.token, owner, repo, branch: input.branch, expected }
  const existing = await openPullRequest(lookup)
  if (existing) return existing
  const response = await github(fetcher, input.token, `/repos/${owner}/${repo}/pulls`, {
    method: "POST",
    body: JSON.stringify({ title: input.title, head: input.branch, base: input.baseBranch, draft: true, body: input.body }),
  })
  if (response.ok) return githubPull(await response.json().catch(() => undefined), lookup)
  await response.body?.cancel().catch(() => {})
  // A concurrent attempt may have won between the lookup and the create.
  const raced = await openPullRequest(lookup).catch(() => undefined)
  if (raced) return raced
  throw new WorkspacePublicationError("GITHUB_UNAVAILABLE", `GitHub rejected the pull request (${response.status}).`)
}
export interface PullRequestComment {
  id: number
  url: string
}

interface CommentLookup {
  owner: string
  repo: string
  pullNumber: number
}

const MAX_COMMENT_PAGES = 5

function commentPrefix(lookup: CommentLookup): string {
  return `https://github.com/${lookup.owner}/${lookup.repo}/issues/${lookup.pullNumber}#issuecomment-`
}

function unexpectedComment(): WorkspacePublicationError {
  return new WorkspacePublicationError("GITHUB_UNAVAILABLE", "GitHub returned an unexpected comment.")
}

function pullRequestComment(value: unknown, lookup: CommentLookup): PullRequestComment {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw unexpectedComment()
  const raw = value as Record<string, unknown>
  let comment: PullRequestComment
  try {
    comment = { id: integerField(raw.id, 1), url: stringField(raw.html_url, PULL_URL) }
  } catch { throw unexpectedComment() }
  if (!comment.url.toLowerCase().startsWith(commentPrefix(lookup).toLowerCase())) throw unexpectedComment()
  return comment
}

interface ListedComment extends PullRequestComment {
  body: string | null
}

function listedComment(value: unknown, lookup: CommentLookup): ListedComment {
  const parsed = pullRequestComment(value, lookup)
  const raw = value as Record<string, unknown>
  return { ...parsed, body: typeof raw.body === "string" ? raw.body : null }
}

async function listPullRequestCommentsPage(input: {
  fetcher: typeof fetch
  token: string
  lookup: CommentLookup
}, page: number, comments: ListedComment[]): Promise<ListedComment[]> {
  const { owner, repo, pullNumber } = input.lookup
  const response = await github(input.fetcher, input.token,
    `/repos/${owner}/${repo}/issues/${pullNumber}/comments?per_page=100&page=${page}`)
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new WorkspacePublicationError("GITHUB_UNAVAILABLE", `GitHub comment lookup failed (${response.status}).`)
  }
  const found: unknown = await response.json().catch(() => undefined)
  if (!Array.isArray(found)) throw unexpectedComment()
  const listed = [...comments, ...found.map((entry) => listedComment(entry, input.lookup))]
  if (!response.headers.get("link")?.includes('rel="next"')) return listed
  if (page >= MAX_COMMENT_PAGES) {
    throw new WorkspacePublicationError("GITHUB_UNAVAILABLE", "GitHub comment lookup exceeded the page limit.")
  }
  return listPullRequestCommentsPage(input, page + 1, listed)
}

async function listPullRequestComments(input: {
  fetcher: typeof fetch
  token: string
  lookup: CommentLookup
}): Promise<ListedComment[]> {
  return listPullRequestCommentsPage(input, 1, [])
}
async function writePullRequestComment(input: {
  fetcher: typeof fetch
  token: string
  lookup: CommentLookup
  method: "POST" | "PATCH"
  path: string
  body: string
}): Promise<PullRequestComment> {
  const response = await github(input.fetcher, input.token, input.path, {
    method: input.method,
    body: JSON.stringify({ body: input.body }),
  })
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new WorkspacePublicationError("GITHUB_UNAVAILABLE", `GitHub comment write failed (${response.status}).`)
  }
  return pullRequestComment(await response.json().catch(() => undefined), input.lookup)
}

/**
 * Post the marked evidence comment, or update the existing one in place.
 *
 * The marker binds the comment to one publication revision, so a retry
 * after a lost response updates the same record instead of duplicating it.
 */
export async function upsertPullRequestComment(input: {
  repository: string
  pullNumber: number
  token: string
  marker: string
  body: string
  fetcher?: typeof fetch
}): Promise<PullRequestComment> {
  if (!Number.isSafeInteger(input.pullNumber) || input.pullNumber < 1 ||
      input.marker.length === 0 || input.marker.length > 512 ||
      input.body.length === 0 || input.body.length > 65536) invalid()
  const { owner, repo } = repositoryIdentity(input.repository)
  const lookup: CommentLookup = { owner, repo, pullNumber: input.pullNumber }
  const fetcher = input.fetcher ?? fetch
  const listed = await listPullRequestComments({ fetcher, token: input.token, lookup })
  const existing = listed.find((comment) => comment.body?.includes(input.marker))
  if (existing) {
    return writePullRequestComment({ fetcher, token: input.token, lookup, method: "PATCH",
      path: `/repos/${owner}/${repo}/issues/comments/${existing.id}`, body: input.body })
  }
  return writePullRequestComment({ fetcher, token: input.token, lookup, method: "POST",
    path: `/repos/${owner}/${repo}/issues/${input.pullNumber}/comments`, body: input.body })
}
