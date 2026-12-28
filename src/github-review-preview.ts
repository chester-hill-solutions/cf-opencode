import { readGitHubReviewSnapshot } from "./github-review-source"
import { readWorkspaceCheckBytes } from "./conversation/workspace-checks"
import type { WorkspaceRepositoryBinding } from "./workspace-repository"
import { githubReviewPreviewBackend as backend } from "./blood/api-github-review-preview"

interface GitHubReviewPreviewOptions {
  binding: () => Promise<WorkspaceRepositoryBinding | undefined>
  token: (repository: string) => Promise<string | undefined>
}

interface PreviewReplyPlan {
  kind: string
  status: number
  body: unknown
  allow: string
  cacheControl: string
}

const PREVIEW = backend.githubReviewPreviewConstants()

function replyPlan(plan: PreviewReplyPlan): Response {
  if (plan.kind === "text") return new Response(String(plan.body), { status: plan.status, headers: { allow: plan.allow } })
  return Response.json(plan.body, { status: plan.status, headers: { "cache-control": plan.cacheControl } })
}

async function readInput(request: Request): Promise<unknown> {
  try {
    const bytes = await readWorkspaceCheckBytes(request.body, PREVIEW.maxBodyBytes, PREVIEW.bodyReadTimeoutMs)
    return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes))
  } catch {
    return null
  }
}

export async function githubReviewPreview(request: Request, options: GitHubReviewPreviewOptions): Promise<Response> {
  const methodGate = backend.githubReviewPreviewMethodGate(request.method)
  if (methodGate.action === "respond") return replyPlan(methodGate.reply)
  const inputPlan = backend.githubReviewPreviewInputPlan(await readInput(request))
  if (inputPlan.action === "respond") return replyPlan(inputPlan.reply)
  const binding = await options.binding()
  const bindingPlan = backend.githubReviewPreviewBindingPlan(binding)
  if (bindingPlan.action === "respond") return replyPlan(bindingPlan.reply)
  if (bindingPlan.action === "throw") {
    // Reproduce the engine's URL error, including platform-specific code and input.
    if (binding) new URL(binding.repository)
    throw new TypeError(bindingPlan.error)
  }

  if (!binding) throw new Error("Missing GitHub review binding")
  const repository = bindingPlan.repository
  try {
    const snapshot = await readGitHubReviewSnapshot({
      repository, pullNumber: inputPlan.input.pullNumber, token: await options.token(binding.repository),
    })
    return replyPlan(backend.githubReviewPreviewResultPlan({
      input: inputPlan.input,
      repository,
      snapshot,
      bindingID: bindingPlan.bindingID,
      currentBinding: await options.binding(),
    }))
  } catch {
    return replyPlan(backend.githubReviewPreviewSourceErrorReply())
  }
}
