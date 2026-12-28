export enum Claim { Forward = 1, Spent, Unavailable }
export enum Probe { Keep = 1, Release, Location, Json }
export enum Redirect { Keep, Delete, Replace }
export type EmailRoute = 1 | 2 | 3 | 4 | 5

export interface AuthEmailWasmExports {
  email_layout(out: number, length: number): number
  email_route(post: number, signup: number, verify: number, limited: number): EmailRoute
  email_pending(route: EmailRoute, status: number): number
  email_sanitize(get: number, head: number, json: number): number
  email_redirect(unsafe: number, same: number): Redirect
  email_claim(db: number, token: number): number
  email_insert(failed: number, changed: number): Claim
  email_probe(threw: number, status: number, location: number, json: number): Probe
  email_release(probe: Probe, parsed: number, signal: number): number
  email_config_error(known: number): number
  email_user_created(db: number): number
}
