import { callJson, wasm } from "./runtime.js"

export interface ConversationRouteWasmExports {
  conversation_boundary(step: RouteStep, yes: boolean): RouteStep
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

export enum RouteStep {
  Done, Mismatch, Bind, Enabled, Schedule, Context, NoSession, ReadTurn, Stamp, Slack,
  Canonical, Forwarded, CanonicalMatch, Current, Compare, CurrentMatch, Bound, Candidate,
  Container = 20, Transport, Url, Onboarding, Native, Running, Intent, Renewal,
  Session = 30, MissingTurn = 40, Turn, SlackDisabled,
}

export const boundary = wasm.conversation_boundary

// A key can change between observations. Keep both equality reads lazy.
export function identity(forwarded: string | undefined, canonical: string | undefined, current: () => string | undefined) {
  let step = boundary(RouteStep.Canonical, Boolean(canonical))
  if (step === RouteStep.Forwarded) step = boundary(step, Boolean(forwarded))
  if (step === RouteStep.CanonicalMatch) step = boundary(step, forwarded === canonical)
  if (step === RouteStep.Current) step = boundary(step, Boolean(current()))
  if (step === RouteStep.Compare) step = boundary(step, Boolean(forwarded))
  if (step === RouteStep.CurrentMatch) step = boundary(step, forwarded === current())
  if (step === RouteStep.Bound) step = boundary(step, Boolean(current()))
  if (step === RouteStep.Candidate) step = boundary(step, Boolean(forwarded))
  return step
}

export function nativeLease(container: boolean, transport: () => boolean, url: () => boolean, onboarding: () => boolean) {
  let step = boundary(RouteStep.Container, container)
  if (step === RouteStep.Transport) step = boundary(step, transport())
  if (step === RouteStep.Url) step = boundary(step, url())
  if (step === RouteStep.Onboarding) step = boundary(step, onboarding())
  return step === RouteStep.Enabled
}
