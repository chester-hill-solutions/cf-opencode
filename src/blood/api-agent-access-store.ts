import type { AgentChoice } from "../agent-access-store"
import type { AuthBinding } from "../auth-session"
import { agentSettingsName, DEFAULT_AGENT, settingsAgent } from "../vault"
import { accessGrant } from "./api-agent-access-grant.js"
import { callOut, wasm, writeText } from "./runtime.js"
import { ChoiceStep, type ChoiceFailure } from "./wasm-agent-access-store.js"

export { ChoiceStep, type ChoiceFailure }

function size(value: unknown) {
  if (value === null) return -2
  return typeof value === "string" ? value.length : -1
}

function valid(choice: AgentChoice | undefined) {
  return wasm.choice_valid(size(choice?.userID), size(choice?.agentScope), size(choice?.grantRevision))
}

export const accessStore = {
  route(path: string) {
    const split = path.indexOf("/") + 1
    const sessionID = split ? path.slice(split) : ""
    const { pointer, length } = writeText(split ? path.slice(0, split) : path)
    const alphabet = !/[^A-Za-z0-9_-]/.test(sessionID)
    return { route: wasm.choice_route(pointer, length, sessionID.length, +alphabet), sessionID }
  },
  authorize(route: ChoiceStep.Session | ChoiceStep.Grant, name: string | undefined, db: boolean) {
    const owner = route === ChoiceStep.Grant ? name === agentSettingsName(DEFAULT_AGENT) : !!settingsAgent(name)
    return wasm.choice_authorize(route, +owner, +db)
  },
  current(method: string, stored: AgentChoice | undefined) {
    return wasm.choice_current(accessGrant.store(method), +(stored === undefined), valid(stored))
  },
  compare(choice: AgentChoice, current: AgentChoice) {
    return wasm.choice_compare(valid(choice), +(choice?.agentScope === current.agentScope))
  },
  bound(binding: AuthBinding | null, sessionID: string, userID: string | null, name: string | undefined) {
    return wasm.choice_bound(+!!binding, +!!binding?.revokedAt, +(binding?.sessionID === sessionID),
      +(binding?.userID === userID), +(!!binding && agentSettingsName(binding) === name))
  },
  failure(code: ChoiceFailure): { status: number; body: { code?: string; error: string } | null } {
    return JSON.parse(callOut((out, length) => wasm.choice_failure(code, out, length)))
  },
}
