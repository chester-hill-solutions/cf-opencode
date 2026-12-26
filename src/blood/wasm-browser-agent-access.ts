export interface BrowserAgentAccessWasmExports {
  browser_access_constants(out: number, length: number): number
  browser_session_allowed(session: number, personal: number, bound: number): number
  browser_session_current(present: number, matches: number): number
  browser_scope_current(matches: number, initial: number, identified: number): number
  browser_home_binding(active: number, tenant: number, agent: number): number
  browser_defer_tenant(decoded: number, length: number): number
}
