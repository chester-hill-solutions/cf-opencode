import { bool, callOut, callText, wasm, writeText } from "./runtime.js"
import type { SuggestError, SuggestMethod } from "./wasm-agent-name-suggestion.js"

export { Outcome, Reservation, Submission, SuggestMethod, type SuggestError } from "./wasm-agent-name-suggestion.js"

export const suggestion = {
  method(method: string) {
    const { pointer, length } = writeText(method)
    return wasm.suggest_method(pointer, length)
  },
  submission(method: SuggestMethod, empty: boolean) {
    return wasm.suggest_submission(method, +empty)
  },
  credential(managed: boolean, active: number) {
    return bool(wasm.suggest_credential(+managed, active))
  },
  quota(method: SuggestMethod, current: boolean, live: boolean) {
    return wasm.suggest_quota(method, +current, +live)
  },
  result(method: SuggestMethod, ok: boolean, status: number, current: boolean) {
    return wasm.suggest_result(method, +ok, status, +current)
  },
  error(status: SuggestError) {
    return callOut((out, length) => wasm.suggest_error(status, out, length))
  },
  payload(model: string) {
    return callText(wasm.suggest_payload, model)
  },
  completion(choices: number, stopped: boolean, text: boolean) {
    return bool(wasm.suggest_completion(choices, +stopped, +text))
  },
  words(classes: string, echoesKey: boolean) {
    const { pointer, length } = writeText(classes)
    return bool(wasm.suggest_words(pointer, length, +echoesKey))
  },
}
