import { turnsBackend as backend } from "./blood/api-turns.js"

/** The work-turn path, URL and link parsing rules run in blood/backend/work_turn_link.blood. */
export function workTurnPath(conversation: string, turnID: string): string | undefined {
  return backend.workTurnPath(conversation, turnID)
}

export function workTurnURL(deployment: URL, conversation: string, turnID: string): string | undefined {
  return backend.workTurnURL(deployment.protocol, deployment.origin, conversation, turnID)
}

export function readWorkTurnLink(search: string): { conversation: string; turnID: string } | undefined {
  return backend.readWorkTurnLink(search)
}
