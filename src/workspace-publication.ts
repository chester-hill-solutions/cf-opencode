import { readPublicGitHead } from "./public-git-refs"
import { parseWorkspaceRevision, type WorkspaceRevisionSelection } from "./workspace-revision"
import {
  invalidPublication as invalid, PUBLICATION_COMMIT as COMMIT, PUBLICATION_PULL_URL as PULL_URL, PUBLICATION_UUID as UUID,
  publicationBoolean as booleanField, publicationInteger as integerField, publicationString as stringField,
  isDraftRejectionStatus, WorkspacePublicationError, type DraftRejectionStatus, type PullRequest,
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
  resolveDraftRejection?: true
}

const MAX_TITLE = 200
const MAX_BODY = 4000

/** A publish request. `requestID` makes a retry the same publication. */
export function parsePublicationRequest(value: unknown): PublicationRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid()
  const body = value as Record<string, unknown>
  if (Object.keys(body).some((key) => !["requestID", "revision", "title", "body", "resolveDraftRejection"].includes(key))) invalid()
  const request: PublicationRequest = { requestID: stringField(body.requestID, UUID) }
  if ("resolveDraftRejection" in body) return parseDraftResolution(body, request)
  if (body.revision !== undefined) {
    try { request.revision = parseWorkspaceRevision(body.revision) } catch { invalid() }
  }
  if (body.title !== undefined) request.title = text(body.title, MAX_TITLE, "title")
  if (body.body !== undefined) request.body = text(body.body, MAX_BODY, "body")
  return request
}

function parseDraftResolution(body: Record<string, unknown>, request: PublicationRequest): PublicationRequest {
  if (body.resolveDraftRejection !== true || Object.keys(body).length !== 2) invalid()
  return { ...request, resolveDraftRejection: true }
}

function text(value: unknown, max: number, field: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max) {
    throw new WorkspacePublicationError("INVALID_PUBLICATION", `${field} must be 1–${max} characters.`)
  }
  return value
}

/** `owner/repo` from a canonical GitHub URL; the binding already validated it. */
export function repositoryIdentity(repository: string): { owner: string; repo: string } {
  const match = /^https:\/\/github\.com\/([^/]+)\/([^/]+)$/.exec(repository)
  const owner = match?.[1]
  const repo = match?.[2]
  if (owner === undefined || repo === undefined) {
    throw new WorkspacePublicationError("INVALID_PUBLICATION", "The bound repository is not a GitHub repository.")
  }
  return { owner, repo }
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
  const raw = value as Record<string, unknown> | null
  if (!raw || typeof raw !== "object") {
    throw new WorkspacePublicationError("GITHUB_UNAVAILABLE", "GitHub returned an unexpected pull request.")
  }
  try {
    const pull = { number: integerField(raw.number, 1), url: stringField(raw.html_url, PULL_URL), draft: booleanField(raw.draft) }
    if (lookup.expected) verifyPullIdentity(raw, lookup, pull)
    return pull
  } catch {
    throw new WorkspacePublicationError("GITHUB_UNAVAILABLE", "GitHub returned an unexpected pull request.")
  }
}

function verifyPullIdentity(raw: Record<string, unknown>, lookup: PullLookup, pull: PullRequest) {
  const head = referenceRecord(raw.head), base = referenceRecord(raw.base)
  const name = `${lookup.owner}/${lookup.repo}`.toLowerCase()
  const repository = (branch: Record<string, unknown>) => stringField(referenceRecord(branch.repo).full_name).toLowerCase()
  if (head.sha !== lookup.expected?.commit || head.ref !== lookup.branch || base.ref !== lookup.expected?.baseBranch ||
    repository(head) !== name || repository(base) !== name || pull.url.toLowerCase() !== `https://github.com/${name}/pull/${pull.number}`) {
    throw new Error("Unexpected pull request identity")
  }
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

function referenceRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw unexpectedReferences()
  return value as Record<string, unknown>
}

function branchReference(value: unknown, prefix: string): { ref: string; sha: string } {
  const { ref, object } = referenceRecord(value)
  const { type, sha } = referenceRecord(object)
  if (typeof ref !== "string" || !ref.startsWith(prefix) || type !== "commit" ||
      typeof sha !== "string" || !COMMIT.test(sha)) throw unexpectedReferences()
  return { ref, sha }
}

function matchingBranch(matches: unknown, branch: string): string | null {
  if (!Array.isArray(matches)) throw unexpectedReferences()
  const exact = `refs/heads/${branch}`
  let head: string | null = null
  for (const match of matches) {
    const { ref, sha } = branchReference(match, exact)
    if (ref !== exact) continue
    if (head !== null) throw unexpectedReferences()
    head = sha
  }
  return head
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

export class DraftCreateRejected extends WorkspacePublicationError {
  constructor(readonly status: DraftRejectionStatus) {
    super("GITHUB_UNAVAILABLE", "GitHub refused the draft pull request.")
  }
}

type RecoveryLookup = {
  repository: string
  branch: string
  baseBranch: string
  commit: string
  token: string
  fetcher?: typeof fetch
}

/** A competing open pull or a closed pull for the exact revision needs manual reconciliation. */
export async function checkDraftRecovery(input: RecoveryLookup): Promise<"clear" | "competing" | PullRequest> {
  const { owner, repo } = repositoryIdentity(input.repository)
  const fetcher = input.fetcher ?? fetch
  const lookup: PullLookup = { fetcher, token: input.token, owner, repo, branch: input.branch,
    expected: { commit: input.commit, baseBranch: input.baseBranch } }
  const query = new URLSearchParams({ head: owner + ":" + input.branch, state: "all", per_page: "100" })
  const response = await github(fetcher, input.token, "/repos/" + owner + "/" + repo + "/pulls?" + query)
  if (!response.ok || response.headers.has("link")) {
    await response.body?.cancel().catch(() => {})
    throw new WorkspacePublicationError("GITHUB_UNAVAILABLE", "GitHub pull request history could not be verified.")
  }
  return checkPullHistory(await response.json().catch(() => undefined), lookup)
}

function checkPullHistory(rows: unknown, lookup: PullLookup): "clear" | "competing" | PullRequest {
  if (!Array.isArray(rows)) throw new WorkspacePublicationError("GITHUB_UNAVAILABLE", "GitHub returned unexpected pull request history.")
  let matching: PullRequest | undefined
  for (const row of rows) {
    const result = checkHistoricalPull(row, lookup)
    if (!result) continue
    if (result === "competing" || matching) return "competing"
    matching = result
  }
  return matching ?? "clear"
}

function checkHistoricalPull(row: unknown, lookup: PullLookup): "competing" | PullRequest | undefined {
  const raw = referenceRecord(row)
  const head = referenceRecord(raw.head)
  const base = referenceRecord(raw.base)
  if (!plausibleRecoveryHead(head, lookup) || typeof base.ref !== "string") return "competing"
  const exact = head.sha === lookup.expected?.commit && base.ref === lookup.expected?.baseBranch
  if (raw.state === "closed") return exact ? "competing" : undefined
  return raw.state === "open" && exact ? githubPull(raw, lookup) : "competing"
}

function plausibleRecoveryHead(head: Record<string, unknown>, lookup: PullLookup): boolean {
  const repository = referenceRecord(head.repo).full_name
  const fullName = lookup.owner + "/" + lookup.repo
  return head.ref === lookup.branch && typeof head.sha === "string" && COMMIT.test(head.sha) &&
    typeof repository === "string" && repository.toLowerCase() === fullName.toLowerCase()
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
  /** Journal the attempt after lookup, immediately before the only create call. */
  permitCreate?: () => Promise<boolean>
  fetcher?: typeof fetch
}): Promise<PullRequest> {
  const fetcher = input.fetcher ?? fetch
  const { owner, repo } = repositoryIdentity(input.repository)
  const expected = input.commit ? { commit: input.commit, baseBranch: input.baseBranch } : undefined
  const lookup: PullLookup = { fetcher, token: input.token, owner, repo, branch: input.branch, expected }
  const existing = await openPullRequest(lookup)
  if (existing) return existing
  if (input.permitCreate && !await input.permitCreate()) {
    throw new WorkspacePublicationError("GITHUB_UNAVAILABLE", "The earlier draft creation is unresolved.")
  }
  const response = await github(fetcher, input.token, `/repos/${owner}/${repo}/pulls`, {
    method: "POST",
    body: JSON.stringify({ title: input.title, head: input.branch, base: input.baseBranch, draft: true, body: input.body }),
  })
  if (response.ok) return githubPull(await response.json().catch(() => undefined), lookup)
  await response.body?.cancel().catch(() => {})
  return recoverFailedDraftCreate(input, lookup, response.status)
}

async function recoverFailedDraftCreate(input: Omit<RecoveryLookup, "commit"> & { commit?: string }, lookup: PullLookup, status: number) {
  // A competing or historical pull means that a refusal alone cannot resolve the attempt.
  if (input.commit && isDraftRejectionStatus(status)) {
    const recovery = await checkDraftRecovery({ ...input, commit: input.commit })
    if (recovery === "clear") throw new DraftCreateRejected(status)
    if (recovery !== "competing") return recovery
  } else {
    const raced = await openPullRequest(lookup).catch(() => undefined)
    if (raced) return raced
  }
  throw new WorkspacePublicationError("GITHUB_UNAVAILABLE", "GitHub rejected the pull request (" + status + ").")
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
