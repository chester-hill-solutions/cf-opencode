import type { MessageInfo } from "../messages"
import type { ConversationState } from "../state"
import { turnDigest } from "../turns"
import { workspaceURLFromSlack } from "../workspace-access"
import type { SlackAccessRequester } from "./requests"

export function isWorkspaceRetry(text: string): boolean {
  return /^(?:please\s+)?(?:try again|retry)(?:\s+please)?[.!]?$/i.test(text.trim()) ||
    /^i (?:have|can provide|can share) (?:an? |the |my )?api key(?: for you)?[.!]?$/i.test(text.trim())
}

function sameRequester(prior: SlackAccessRequester, current: SlackAccessRequester): boolean {
  return prior.user === current.user && prior.team === current.team && prior.channel === current.channel &&
    prior.thread === current.thread && prior.origin === current.origin
}

/** Read the message portion of a retained Slack prompt, without consulting its memory or channel context. */
function authoredMessage(prompt: string): string {
  const body = prompt.split(/\n<\/(?:workspace_context|slack_access)>\n\n/).at(-1) ?? prompt
  const wrapped = /^<slack_context [^\n]+>\n[\s\S]*?\n<\/slack_context>\n\n<message>\n([\s\S]*)\n<\/message>$/.exec(body)
  return wrapped?.[1] ?? body
}

async function retainedWorkspaceURLs(messages: MessageInfo[], catalog: string) {
  const entries = await Promise.all(messages.filter(item => item.type === "user").slice(-30).map(async ({ text }) => {
    if (!text) return undefined
    const url = workspaceURLFromSlack(authoredMessage(text), catalog)
    return url ? [await turnDigest({ text, delivery: "queue" }), url] as const : undefined
  }))
  return new Map(entries.filter(entry => entry !== undefined))
}

/** Retained sessions can predate workspace URL capture on the signed turn. */
export async function previousSlackWorkspace(state: ConversationState, requester: SlackAccessRequester, messages: MessageInfo[], catalog?: string) {
  if (!state.turns || !catalog) return undefined
  const earlier = state.turns.findIndex(turn => turn.id === state.turnID)
  if (earlier <= 0) return undefined
  const turns = state.turns.slice(Math.max(0, earlier - 20), earlier).filter(turn =>
    turn.sessionID === state.sessionID && turn.slackAccessRequester && sameRequester(turn.slackAccessRequester, requester))
  if (!turns.length) return undefined
  const urls = await retainedWorkspaceURLs(messages, catalog)
  for (const turn of turns.reverse()) {
    const url = turn.slackAccessRequester?.workspaceURL ?? urls.get(turn.digest)
    if (url) return url
  }
  return undefined
}
