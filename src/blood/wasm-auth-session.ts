export interface AuthSessionWasmExports {
  auth_tenant(input: number, length: number): number
  auth_inherit(existing: number, teamMissing: number, revokedMissing: number): number
  auth_first(input: number, length: number): number
  auth_read(configError: number, found: number, issue: number, out: number, capacity: number): number
  auth_errors(out: number, capacity: number): number
  auth_user(user: number, length: number): number
  auth_timestamp(value: number): number
  auth_identity(session: number, user: number, email_length: number): number
  auth_binding(put: number, session: number, tenant: number, agent: number, user: number, team: number, created: number, revoked: number): number
  auth_path(id: number, action: number, revoke: number, extra: number): number
  auth_route(valid: number, revoke: number, method: number, length: number, out: number, capacity: number): number
  auth_owner(count: number): number
  auth_window(now: number, expires: number, created: number, updated: number, absolute: number, idle: number): number
  auth_start(header: number, cookie: number, out: number, capacity: number): number
  auth_bearer(api: number, mcp: number, out: number, capacity: number): number
  auth_bound(found: number, revoked: number, same_user: number, scoped: number, same_tenant: number, out: number, capacity: number): number
  auth_safe(method: number, length: number): number
  auth_csrf(trusted: number, configured: number, matches: number, out: number, capacity: number): number
  auth_tenant_source(api: number, tenants: number, conversations: number): number
}
