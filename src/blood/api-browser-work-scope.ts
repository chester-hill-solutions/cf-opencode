import type { AgentRef } from "../tenancy"
import { bool, callOut, callText, wasm, writeTriple } from "./runtime.js"

type Failure = { status: number; error: string }
type Controls = {
  denied: Failure; unavailable: Failure; invalid: Failure; unconfirmed: Failure
  snapshot: number; admin: { canRename: false; suggestionAvailable: false }
  budgetUSD: number; limit: number; timeout: number
}
export type WorkRoute = "deny" | "pass" | "snapshot" | "slack" | "team" | "keys" | "name" | "admin" |
  "webhook" | "automations" | "preferences" | "save" | "provider" | "registry" | "usage"

export const browserWork = {
  controls: JSON.parse(callOut(wasm.browser_work_controls)) as Controls,
  route(method: string, path: string, { role, active }: { role?: string; active: AgentRef | null }, sameTenant: boolean): WorkRoute {
    const agent = active && { tenantID: active.tenantID, agentID: active.agentID }
    return callText(wasm.browser_work_route, JSON.stringify({ method, path, role: role ?? "", agent, sameTenant })) as WorkRoute
  },
  registry(key: string, agent: AgentRef, lastSeenAt: unknown, branch: unknown) {
    const p = writeTriple(key, agent.tenantID, agent.agentID)
    return wasm.browser_registry_item(p.firstPointer, p.firstLength, p.secondPointer, p.secondLength,
      p.thirdPointer, p.thirdLength, Number(Number.isFinite(lastSeenAt)), Number(branch !== undefined))
  },
  selected(session: boolean, scope: boolean) {
    return bool(wasm.browser_webhook_selection(Number(session), Number(scope)))
  },
  index(browser: boolean, saved: boolean) {
    return bool(wasm.browser_work_index(Number(browser), Number(saved)))
  },
  preferences(value: unknown): value is object {
    return bool(wasm.browser_work_preferences(Number(value !== null && typeof value === "object"), Number(Array.isArray(value))))
  },
}
