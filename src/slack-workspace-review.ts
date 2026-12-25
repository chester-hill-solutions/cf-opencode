import { backend } from "./blood/backend"
import type { SlackWorkspaceReview } from "./workspace-review"

export function formatSlackWorkspaceReview(input: SlackWorkspaceReview): string {
  return backend.formatSlackWorkspaceReview(input)
}

export async function slackWorkspaceReview(rawArgs: string, read?: () => Promise<SlackWorkspaceReview>): Promise<string> {
  const reply = backend.slackReviewGate(rawArgs, Boolean(read))
  if (reply || !read) return reply
  try {
    return formatSlackWorkspaceReview(await read())
  } catch {
    return backend.slackReviewGate(rawArgs, true, true)
  }
}
