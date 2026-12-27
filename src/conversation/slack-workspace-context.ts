import { workspaceAccessRootBackend as backend } from "../blood/api-workspace-access-root"
import type { MessageInfo } from "../messages"
import type { ConversationState } from "../state"
import { turnDigest } from "../turns"
import type { SlackAccessRequester } from "./requests"

export function isWorkspaceRetry(text: string): boolean {
  return backend.slackWorkspaceRetry(text)
}

/** Retained sessions can predate workspace URL capture on the signed turn. */
export async function previousSlackWorkspace(state: ConversationState, requester: SlackAccessRequester, messages: MessageInfo[], catalog?: string) {
  const plan = backend.slackWorkspaceContextPlan({
    turns: state.turns?.map(({ id, sessionID, digest, slackAccessRequester }) => ({ id, sessionID, digest, slackAccessRequester })),
    turnID: state.turnID, sessionID: state.sessionID, requester, catalog,
    messages: messages.map(({ type, text }) => ({ type, text })),
  })
  const digests = await Promise.all(plan.links.map(({ index }) =>
    turnDigest({ text: messages[index]?.text ?? "", delivery: "queue" })))
  return backend.slackWorkspaceContextResult({ ...plan, digests }) ?? undefined
}
