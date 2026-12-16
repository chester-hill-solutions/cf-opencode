import { matchGitHubReviewState } from "./github-review-trigger"
import { readGitHubReviewSnapshot } from "./github-review-source"
import { githubReviewPreviewInput } from "./github-review-preview-contract"
import { readWorkspaceCheckBytes } from "./conversation/workspace-checks"
import type { WorkspaceRepositoryBinding } from "./workspace-repository"

interface GitHubReviewPreviewOptions {
  binding: () => Promise<WorkspaceRepositoryBinding | undefined>
  token: (repository: string) => Promise<string | undefined>
}

function reply(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } })
}

async function readInput(request: Request): Promise<unknown> {
  try {
    const bytes = await readWorkspaceCheckBytes(request.body, 4096, 5000)
    return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes))
  } catch {
    return null
  }
}

export async function githubReviewPreview(request: Request, options: GitHubReviewPreviewOptions): Promise<Response> {
  if (request.method !== "POST") return new Response("method not allowed", { status: 405, headers: { allow: "POST" } })
  const parsed = githubReviewPreviewInput.safeParse(await readInput(request))
  if (!parsed.success) return reply({ error: "Enter a PR number, reviewer or team ID, target branch, and required labels." }, 400)
  const binding = await options.binding()
  if (!binding) return reply({ error: "Select a GitHub repository in a persistent Work conversation." }, 409)

  const { pullNumber, reviewer, baseBranch, requiredLabels } = parsed.data
  const repository = new URL(binding.repository).pathname.slice(1)
  try {
    const snapshot = await readGitHubReviewSnapshot({ repository, pullNumber, token: await options.token(binding.repository) })
    if ((await options.binding())?.bindingID !== binding.bindingID) {
      return reply({ error: "The Work repository changed. Refresh it before previewing again." }, 409)
    }
    const requested = (reviewer.kind === "user" ? snapshot.requestedUsers : snapshot.requestedTeams).includes(reviewer.id)
    const result = matchGitHubReviewState({ repository, repositoryID: snapshot.repositoryID, reviewer, baseBranch, labels: requiredLabels }, snapshot, requested)
    return reply({ repository, pullNumber, headSHA: snapshot.headSHA, ...result })
  } catch {
    return reply({ error: "The pull request could not be verified with the connected GitHub access." }, 503)
  }
}
