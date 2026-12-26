import { callJson, wasm } from "./runtime.js"

export interface ConversationRouteWasmExports {
  conversation_route(input: number, length: number, out: number, outLength: number): number
}

interface RouteReply {
  status: number
  text?: string
  body?: unknown
  notice?: string
}

// Only route metadata and individual probe outcomes cross this boundary.
export function effects(stage: string, path?: string, method?: string, yes?: boolean): string[] {
  return callJson({ stage, path, method, yes }, wasm.conversation_route)
}

export function reply(stage: string): RouteReply {
  return callJson({ stage }, wasm.conversation_route)
}

// Only constant, input-free plans are shared across requests.
export const entryPlans = {
  cleanupPhases: Object.freeze(effects("cleanupPhases")),
  cleanupWork: Object.freeze(effects("cleanupWork")),
  cleanupRemove: Object.freeze(effects("cleanupRemove")),
  fetch: Object.freeze(effects("fetch")),
  request: Object.freeze(effects("request")),
  protected: Object.freeze(effects("protected")),
  unhandled: Object.freeze(effects("unhandled")),
} as const
