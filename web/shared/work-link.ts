import { KEY_PATTERN } from "../../src/conversation-key-pattern"
import { readWorkTurnLink } from "./contracts/work-turn-link"

export function conversationLink(conversation: string) {
  return "/workspace/?" + new URLSearchParams({ conversation })
}

/** An automation may have no previous turn. Never downgrade an invalid turn link. */
export function readWorkLink(search: string): { conversation: string; turnID?: string } | undefined {
  const params = new URLSearchParams(search)
  if (params.has("turn")) return readWorkTurnLink(search)
  const conversations = params.getAll("conversation")
  const [conversation] = conversations
  if (params.has("new") || conversations.length !== 1 || !conversation || !KEY_PATTERN.test(conversation)) return
  if (conversation !== "." && conversation !== "..") return { conversation }
  return undefined
}
