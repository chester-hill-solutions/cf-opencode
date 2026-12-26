export interface AgentProviderStoreWasmExports {
  provider_store_config(out: number, capacity: number): number
  provider_store_route(scoped: number, get: number, put: number): 200 | 204 | 403 | 405
  provider_store_accept(saved: number, next: number, length: number): number
  provider_store_next(revision: number): number
  provider_store_edit(input: number, length: number, out: number, capacity: number): number
  provider_store_expiry(input: number, length: number): number
  provider_store_desired(oauth: number, expires: number, now: number): number
  provider_store_order(input: number, length: number, out: number, capacity: number): number
  provider_store_action(install: number, found: number, active: number): 0 | 1 | 2 | 3
  provider_store_projection(oauth: number, stringOrg: number, out: number, capacity: number): number
}
