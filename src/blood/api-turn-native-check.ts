import { callJson, wasm } from "./runtime.js"
import { callDecodedJson } from "./stored-json.js"

export type TurnNativeCheckDecision = { ok: true } | { ok: false; error: string }

export interface TurnNativeCheckOwner {
  turnID: string
  sessionID: string
  operationID: string
  revisionID: string
}

export type TurnNativeCheckActiveOwner =
  | { ok: true; owner: TurnNativeCheckOwner }
  | { ok: false; error: string }

export interface TurnNativeCheckStartResult {
  requestID: string
  inputRevision: string
  status: string
}

export type TurnNativeCheckObservedResult = {
  requestID: string
  inputRevision: string
  status: string
  nativeOutcome?: string
  publishedRevision?: string
  candidateRevision?: string
}

export type TurnNativeCheckObservePlan =
  | { kind: "result"; result: TurnNativeCheckObservedResult }
  | { kind: "proceed" }

export const turnNativeCheckBackend = {
  turnNativeCheckInputGate(input: unknown): TurnNativeCheckDecision {
    return callJson(input, (p, l, o, ol) => wasm.turn_native_check_input_gate(p, l, o, ol))
  },
  turnNativeCheckRequestIdGate(input: unknown): TurnNativeCheckDecision {
    return callJson(input, (p, l, o, ol) => wasm.turn_native_check_request_id_gate(p, l, o, ol))
  },
  turnNativeCheckActiveOwner(input: unknown): TurnNativeCheckActiveOwner {
    return callJson(input, (p, l, o, ol) => wasm.turn_native_check_active_owner(p, l, o, ol))
  },
  turnNativeCheckOwnedGate(input: unknown): TurnNativeCheckDecision {
    return callJson(input, (p, l, o, ol) => wasm.turn_native_check_owned_gate(p, l, o, ol))
  },
  turnNativeCheckCommandGate(input: unknown): TurnNativeCheckDecision {
    return callJson(input, (p, l, o, ol) => wasm.turn_native_check_command_gate(p, l, o, ol))
  },
  turnNativeCheckObservePlan<T = TurnNativeCheckObservePlan>(input: unknown): T {
    return callDecodedJson<T>(input, (p, l, o, ol) => wasm.turn_native_check_observe_plan(p, l, o, ol))
  },
  turnNativeCheckPublicationResult<T = TurnNativeCheckObservedResult>(input: unknown): T {
    return callDecodedJson<T>(input, (p, l, o, ol) => wasm.turn_native_check_publication_result(p, l, o, ol))
  },
  turnNativeCheckStartResult<T = TurnNativeCheckStartResult>(input: unknown): T {
    return callDecodedJson<T>(input, (p, l, o, ol) => wasm.turn_native_check_start_result(p, l, o, ol))
  },
  turnNativeCheckShouldWait(input: unknown): boolean {
    return callJson<boolean>(input, (p, l, o, ol) => wasm.turn_native_check_should_wait(p, l, o, ol)) === true
  },
}
