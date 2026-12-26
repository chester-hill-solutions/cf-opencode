import { bool, callOut, wasm, writeText } from "./runtime.js"

type Failure = { status: number; body: { error: string; code?: string } }
type Controls = {
  headers: Record<string, string>
  sessionHeader: string
  scopeHeader: string
  initial: string
  required: Failure
  signin: Failure
  reload: Failure
  unavailable: Failure
}

export const browserAccess = {
  controls: JSON.parse(callOut(wasm.browser_access_constants)) as Controls,
  deferTenant(decoded: string) {
    const { pointer, length } = writeText(decoded)
    return bool(wasm.browser_defer_tenant(pointer, length))
  },
  allowed(session: boolean, personal: boolean, bound: boolean) {
    return bool(wasm.browser_session_allowed(Number(session), Number(personal), Number(bound)))
  },
  current(present: boolean, matches: boolean) {
    return bool(wasm.browser_session_current(Number(present), Number(matches)))
  },
  scope(matches: boolean, initial: boolean, identified: boolean) {
    return bool(wasm.browser_scope_current(Number(matches), Number(initial), Number(identified)))
  },
  home(active: boolean, tenant: boolean, agent: boolean) {
    return bool(wasm.browser_home_binding(Number(active), Number(tenant), Number(agent)))
  },
}
