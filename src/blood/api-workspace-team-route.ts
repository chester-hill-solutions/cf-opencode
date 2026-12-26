import type { DelegatedRole } from "../workspace-team"
import { callJson, wasm } from "./runtime.js"

type Rejection = { action: "reject"; status: number; error: string }
type Empty = { action: "empty" }
type Operation = "people" | "invite" | "cancel" | "edit" | "remove" | "preview" | "accept"
type Start = { action: Operation; limit: number; fromBody: boolean }

// All control words and valid tenant IDs are ASCII. Keep invalid UTF-16 out
// of the JSON ABI without changing delimiters or making an invalid ID valid.
function control(value: unknown) {
  return typeof value === "string" ? value.replace(/\P{ASCII}/gu, "?") : null
}

export const teamRequest = {
  start(route: "team" | "bootstrap", method: string, suffix: string, settings: boolean): Start | Rejection {
    return callJson({ step: "start", route, method, suffix: control(suffix), settings }, wasm.workspace_team_request)
  },
  slack(method: string): { action: "slack"; limit: number } | Rejection {
    return callJson({ step: "start", route: "slack", method }, wasm.workspace_team_request)
  },
  body({ action, bootstrap, body, tenant }: { action: Operation; bootstrap: boolean; body?: object; tenant: unknown }): { action: "send" } | Rejection {
    const role = bootstrap && body ? control(Reflect.get(body, "role")) : null
    return callJson({
      step: "body", action, bootstrap, object: Boolean(body), tenant: bootstrap ? null : control(tenant), role,
    }, wasm.workspace_team_request)
  },
  options(selector: string | null | undefined, fallback: string): Empty | { action: "hints" } | { action: "lookup"; tenant: string } {
    return callJson({ step: "options", selector: selector === undefined ? undefined : control(selector), fallback }, wasm.workspace_team_request)
  },
  access({ status, ok }: Response): Empty | { action: "read" } | { action: "throw"; error: string } {
    return callJson({ step: "access", status, ok }, wasm.workspace_team_request)
  },
  membership(role: unknown, incarnation: unknown): Empty | { action: "agents"; role: DelegatedRole; personal: boolean; prefix: string } {
    return callJson({ step: "membership", role: control(role), incarnation: Boolean(incarnation) }, wasm.workspace_team_request)
  },
}
