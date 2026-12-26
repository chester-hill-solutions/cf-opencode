export interface BrowserWorkScopeWasmExports {
  browser_work_controls(out: number, length: number): number
  browser_work_route(input: number, length: number, out: number, capacity: number): number
  browser_registry_item(key: number, length: number, tenant: number, tenantLength: number,
    agent: number, agentLength: number, finite: number, branch: number): number
  browser_webhook_selection(session: number, scope: number): number
  browser_work_index(browser: number, saved: number): number
  browser_work_preferences(object: number, array: number): number
}
