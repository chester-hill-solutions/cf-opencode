import { bool, callOut, wasm, writeText } from "./runtime.js"
import type { FeedbackLookup } from "../harness-feedback-github.js"

function textDecision(check: (pointer: number, length: number) => number, value: string) {
  const { pointer, length } = writeText(value)
  return check(pointer, length)
}

export const feedbackPolicy: Readonly<{
  webhookBytes: number; timeoutMs: number; invalidBody: number; disabled: number; ignored: number
}> = Object.freeze(JSON.parse(callOut(wasm.feedback_route_policy)))

export const feedbackRoutes = {
  method: (method: string) => textDecision(wasm.feedback_method_status, method),
  webhook: (path: string) => bool(textDecision(wasm.feedback_webhook_path, path)),
  ready: (length: number, configured: boolean) => bool(wasm.feedback_webhook_ready(length, Number(configured))),
  auth: (valid: boolean) => wasm.feedback_auth_status(Number(valid)),
  media: (media: string | null) => textDecision(wasm.feedback_media_status, media ?? ""),
  event: (event: string | null) => textDecision(wasm.feedback_event_status, event ?? ""),
  target(repository: number, issue: number): { key: string; workingBranch: string } {
    return JSON.parse(callOut((out, capacity) => wasm.feedback_target(repository, issue, out, capacity)))
  },
  needsLookup: (status: number) => bool(wasm.feedback_needs_lookup(status)),
  queue(lookup: FeedbackLookup): { status: number; path: string } {
    const { pointer, length } = writeText(typeof lookup === "string" ? lookup : "retry")
    return JSON.parse(callOut((out, capacity) => wasm.feedback_queue_plan(pointer, length, out, capacity)))
  },
  selection: (ok: boolean, status: number) => wasm.feedback_selection_status(Number(ok), status),
  register: (status: number) => bool(wasm.feedback_register(status)),
}
