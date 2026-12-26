export interface SlackSignInWasmExports {
  signin_identifier(nonce: number, length: number, alphabet: number): number
  signin_selection(requested: number, listed: number): number
  signin_route(root: number, start: number, callback: number, get: number, out: number, capacity: number): number
  signin_redirect(fragment: number, https: number, http: number, local: number): number
  signin_config(client: number, redirect: number, listed: number, safe: number): number
  signin_setup(config: number, client: number, secret: number, out: number, capacity: number): number
  signin_profile(team: number, user: number, email: number, name: number): number
  signin_state(length: number, parts: number, verified: number, parsed: number, expired: number, out: number, capacity: number): number
  signin_start(allowed: number, reserved: number, out: number, capacity: number): number
  signin_callback(allowed: number, echoed: number, bound: number, out: number, capacity: number): number
  signin_spent(consumed: number, provider_error: number, code: number, exchanged: number, out: number, capacity: number): number
  signin_tenant(found: number, out: number, capacity: number): number
  signin_user(existing: number, verified: number, out: number, capacity: number): number
  signin_binding(agent: number, written: number, out: number, capacity: number): number
  signin_status(reason: number, length: number): number
}
