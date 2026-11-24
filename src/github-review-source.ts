import { z } from "zod"
import { readBoundedJsonResponse } from "./http-json"

/** Safe, read-only GitHub pull request snapshot used by review triggers. */
export class GitHubReviewSourceError extends Error {
  constructor() {
    super("GitHub review snapshot is unavailable or invalid.")
    this.name = "GitHubReviewSourceError"
  }
}

export interface GitHubReviewSnapshot {
  repository: string
  repositoryID: number
  pullNumber: number
  headSHA: string
  baseSHA: string
  baseBranch: string
  draft: boolean
  state: "open" | "closed"
  labels: string[]
  requestedUsers: number[]
  requestedTeams: number[]
}

export type GithubFetch = (url: string, init: RequestInit) => Promise<Response>
type SnapshotInput = { repository: string; pullNumber: number; token?: string; fetcher?: GithubFetch }
const MAX_RESPONSE_BYTES = 1024 * 1024
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const REPOSITORY = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[a-z0-9_.-]{1,100}$/
const positiveID = z.number().int().positive().safe()
const repositorySchema = z.object({ full_name: z.string(), id: positiveID, name: z.string().optional() })
const pullSchema = z.object({
  number: positiveID,
  draft: z.boolean(),
  state: z.enum(["open", "closed"]),
  base: z.object({ ref: z.string().min(1).max(255), sha: z.string().regex(SHA), repo: repositorySchema }),
  head: z.object({ sha: z.string().regex(SHA) }),
  labels: z.array(z.object({ name: z.string() })),
  requested_reviewers: z.array(z.object({ id: positiveID })),
  requested_teams: z.array(z.object({ id: positiveID })),
})

function fail(): never { throw new GitHubReviewSourceError() }

function validRepository(repository: unknown): repository is string {
  if (typeof repository !== "string" || repository.length > 140 || !REPOSITORY.test(repository) || repository !== repository.toLowerCase()) return false
  const [owner, repo] = repository.split("/")
  return validOwner(owner) && validRepoName(repo)
}

function validOwner(owner: string | undefined): boolean { return owner !== undefined && !owner.includes("--") }
function validRepoName(repo: string | undefined): boolean {
  return repo !== undefined && repo !== "." && repo !== ".." && !repo.endsWith(".") && !repo.endsWith(".git")
}

function validInput(input: SnapshotInput): boolean {
  return !!input && validRepository(input.repository) && Number.isSafeInteger(input.pullNumber) && input.pullNumber > 0 &&
    (input.token === undefined || (typeof input.token === "string" && input.token.length > 0))
}

function parseSnapshot(value: unknown, input: SnapshotInput, repo: string): GitHubReviewSnapshot {
  const parsed = pullSchema.safeParse(value)
  if (!parsed.success) return fail()
  const pull = parsed.data
  if (pull.number !== input.pullNumber || pull.base.repo.full_name.toLowerCase() !== input.repository ||
      (pull.base.repo.name !== undefined && pull.base.repo.name.toLowerCase() !== repo)) return fail()
  return {
    repository: input.repository,
    repositoryID: pull.base.repo.id,
    pullNumber: pull.number,
    headSHA: pull.head.sha,
    baseSHA: pull.base.sha,
    baseBranch: pull.base.ref,
    draft: pull.draft,
    state: pull.state,
    labels: pull.labels.map((label) => label.name),
    requestedUsers: pull.requested_reviewers.map((user) => user.id),
    requestedTeams: pull.requested_teams.map((team) => team.id),
  }
}

async function readGitHubJSON(input: Pick<SnapshotInput, "repository" | "token" | "fetcher">, resource: string): Promise<unknown> {
  const headers = new Headers({ accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "aboiteau" })
  if (input.token !== undefined) headers.set("authorization", `Bearer ${input.token}`)
  const path = resource ? `/repos/${input.repository}/${resource}` : `/repos/${input.repository}`
  const response = await (input.fetcher ?? fetch)(`https://api.github.com${path}`, {
    method: "GET", headers, signal: AbortSignal.timeout(20_000), redirect: "manual",
  })
  if (response.status !== 200 || response.headers.has("location")) {
    void response.body?.cancel().catch(() => {})
    return fail()
  }
  return readBoundedJsonResponse(response, MAX_RESPONSE_BYTES, 20_000)
}

/** Verify canonical repository identity through GitHub's fixed REST endpoint. */
export async function readGitHubReviewRepository(input: { repository: string; token?: string; fetcher?: GithubFetch }): Promise<{ repository: string; repositoryID: number }> {
  if (!input || !validRepository(input.repository) ||
      (input.token !== undefined && (typeof input.token !== "string" || input.token.length === 0))) return fail()
  try {
    const parsed = repositorySchema.safeParse(await readGitHubJSON(input, ""))
    if (!parsed.success || parsed.data.full_name.toLowerCase() !== input.repository) return fail()
    return { repository: input.repository, repositoryID: parsed.data.id }
  } catch { return fail() }
}

/** Read one PR from the canonical GitHub REST endpoint with redirects disabled. */
export async function readGitHubReviewSnapshot(input: SnapshotInput): Promise<GitHubReviewSnapshot> {
  if (!validInput(input)) return fail()
  const [, repo] = input.repository.split("/")
  try {
    const value = await readGitHubJSON(input, `pulls/${input.pullNumber}`)
    return parseSnapshot(value, input, repo ?? "")
  } catch { return fail() }
}

export interface GitHubReviewPatch {
  path: string
  previousPath?: string
  status: "added" | "removed" | "modified" | "renamed" | "copied" | "changed" | "unchanged"
  patch: string
  additions: number
  deletions: number
}

/** Immutable, read-only textual diff between two verified commits. */
export interface GitHubReviewDiff {
  repository: string
  baseSHA: string
  mergeBaseSHA: string
  headSHA: string
  treeSHA: string
  files: GitHubReviewPatch[]
}

export type GitHubReviewDiffInput = { repository: string; baseSHA: string; headSHA: string; token?: string; fetcher?: GithubFetch }
const compareSchema = z.object({
  base_commit: z.object({ sha: z.string().regex(SHA) }),
  merge_base_commit: z.object({ sha: z.string().regex(SHA) }),
  commits: z.array(z.object({ sha: z.string().regex(SHA), commit: z.object({ tree: z.object({ sha: z.string().regex(SHA) }) }) })).min(1),
  files: z.array(z.object({
    filename: z.string().min(1).max(4096),
    previous_filename: z.string().min(1).max(4096).optional(),
    status: z.enum(["added", "removed", "modified", "renamed", "copied", "changed", "unchanged"]),
    patch: z.string().min(1),
    additions: z.number().int().nonnegative().safe(),
    deletions: z.number().int().nonnegative().safe(),
  })),
})

function validDiffInput(input: GitHubReviewDiffInput): boolean {
  return !!input && validRepository(input.repository) && SHA.test(input.baseSHA) && SHA.test(input.headSHA) &&
    (input.token === undefined || (typeof input.token === "string" && input.token.length > 0))
}

function hunkRange(header: string): { oldLines: number; newLines: number } {
  const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@.*$/.exec(header)
  if (!match) return fail()
  const oldLines = Number(match[2] ?? 1)
  const newLines = Number(match[4] ?? 1)
  if (!Number.isSafeInteger(oldLines) || !Number.isSafeInteger(newLines)) return fail()
  return { oldLines, newLines }
}

function countHunk(hunk: string): { additions: number; deletions: number } {
  const [header, ...lines] = hunk.split("\n")
  const expected = hunkRange(header ?? "")
  let context = 0
  let additions = 0
  let deletions = 0
  for (const line of lines) {
    if (line === "\\ No newline at end of file") continue
    switch (line[0]) {
      case " ": context++; break
      case "+": additions++; break
      case "-": deletions++; break
      default: return fail()
    }
  }
  if (context + additions !== expected.newLines || context + deletions !== expected.oldLines) return fail()
  return { additions, deletions }
}

/** Check that every hunk is complete and its textual line counts match GitHub metadata. */
function validatePatch(patch: string, additions: number, deletions: number): boolean {
  const text = patch.endsWith("\n") ? patch.slice(0, -1) : patch
  let countedAdditions = 0
  let countedDeletions = 0
  for (const hunk of text.split(/\n(?=@@ )/)) {
    const counts = countHunk(hunk)
    countedAdditions += counts.additions
    countedDeletions += counts.deletions
  }
  return countedAdditions === additions && countedDeletions === deletions
}

function parseComparison(value: unknown, input: GitHubReviewDiffInput): GitHubReviewDiff {
  const compare = compareSchema.parse(value)
  const finalCommit = compare.commits.at(-1)
  if (!finalCommit || compare.base_commit.sha !== input.baseSHA || finalCommit.sha !== input.headSHA) return fail()
  if (compare.files.length >= 300 || (compare.files.length === 0 && input.baseSHA !== input.headSHA)) return fail()
  const files = compare.files.map((file): GitHubReviewPatch => {
    if (file.status === "renamed" && file.previous_filename === undefined) return fail()
    if (!validatePatch(file.patch, file.additions, file.deletions)) return fail()
    return {
      path: file.filename,
      ...(file.previous_filename === undefined ? {} : { previousPath: file.previous_filename }),
      status: file.status,
      patch: file.patch,
      additions: file.additions,
      deletions: file.deletions,
    }
  })
  const result: GitHubReviewDiff = {
    repository: input.repository,
    baseSHA: input.baseSHA,
    mergeBaseSHA: compare.merge_base_commit.sha,
    headSHA: input.headSHA,
    treeSHA: finalCommit.commit.tree.sha,
    files,
  }
  if (new TextEncoder().encode(JSON.stringify(result)).byteLength > 128 * 1024) return fail()
  return result
}

/** Read an unpaginated compare response and bind it to both requested commit SHAs. */
export async function readGitHubReviewDiff(input: GitHubReviewDiffInput): Promise<GitHubReviewDiff> {
  if (!validDiffInput(input)) return fail()
  try {
    const value = await readGitHubJSON(input, `compare/${input.baseSHA}...${input.headSHA}`)
    return parseComparison(value, input)
  } catch { return fail() }
}
