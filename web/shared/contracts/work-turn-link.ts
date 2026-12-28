import { KEY_PATTERN } from "../../../src/conversation-key-pattern"

const WORK_TURN_ID = /^[A-Za-z0-9_-]{1,128}$/

function isWorkTurn(conversation: string, turnID: string): boolean {
  return conversation !== "." && conversation !== ".." && KEY_PATTERN.test(conversation) && WORK_TURN_ID.test(turnID)
}

export function workTurnPath(conversation: string, turnID: string): string | undefined {
  if (!isWorkTurn(conversation, turnID)) return undefined
  return `/workspace/?${new URLSearchParams({ conversation, turn: turnID })}`
}

export function workTurnURL(deployment: URL, conversation: string, turnID: string): string | undefined {
  const path = workTurnPath(conversation, turnID)
  if (path && (deployment.protocol === "https:" || deployment.protocol === "http:")) {
    return new URL(path, deployment.origin).href
  }
  return undefined
}

export function readWorkTurnLink(search: string): { conversation: string; turnID: string } | undefined {
  const params = new URLSearchParams(search)
  const conversations = params.getAll("conversation")
  const turns = params.getAll("turn")
  const [conversation] = conversations
  const [turnID] = turns
  if (conversations.length !== 1 || turns.length !== 1 || !conversation || !turnID) return undefined
  return isWorkTurn(conversation, turnID) ? { conversation, turnID } : undefined
}
