import { callOut, wasm, writeText } from "./runtime.js"
import type { NameBody, NameScope, NameStep } from "./wasm-agent-name-route.js"

export { NameStep, type NameBody } from "./wasm-agent-name-route.js"

export const nameRoute = {
  scope(facts: { active: boolean; user: boolean; session: boolean; personal: boolean; fallback: boolean }) {
    const { active, user, session, personal, fallback } = facts
    return wasm.agent_name_scope(+active, +user, +session, +personal, +fallback)
  },
  action(operation: string, scope: NameScope, owned: boolean, unowned: boolean) {
    const { pointer, length } = writeText(operation)
    return wasm.agent_name_action(pointer, length, scope, +owned, +unowned)
  },
  body(action: NameBody, facts: { object: boolean; keys: number; name: boolean; expected: boolean }) {
    const { object, keys, name, expected } = facts
    return wasm.agent_name_body(action, +object, keys, +name, +expected)
  },
  written(changes: number) {
    return wasm.agent_name_written(changes)
  },
  error(code: NameStep): { status: number; error: string } {
    return JSON.parse(callOut((out, length) => wasm.agent_name_error(code, out, length)))
  },
}
