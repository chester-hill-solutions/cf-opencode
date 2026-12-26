import type { SlackAuditReason, SlackStateVerification } from "../auth-slack"
import { bool, callOut, wasm, writeText } from "./runtime.js"

type StateFailure = Extract<SlackStateVerification, { ok: false }>["reason"]
type Status = SlackAuditReason | "method" | "missing" | "inert" | "signAuthorize" | "signedIn"
type Pending = -1 | 0 | 1

// Public labels and structural facts only. No request strings or provider fields.
export const signIn = {
  route(path: string, method: string) {
    const root = "/api/auth/slack"
    return callOut((out, n) => wasm.signin_route(Number(path === root), Number(path === `${root}/start`),
      Number(path === `${root}/callback`), Number(method === "GET"), out, n)) as "missing" | "method" | "start" | "callback"
  },
  status(reason: Status) {
    const { pointer, length } = writeText(reason)
    return wasm.signin_status(pointer, length)
  },
  redirect(url: URL) {
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    return bool(wasm.signin_redirect(Number(Boolean(url.hash)), Number(url.protocol === "https:"),
      Number(url.protocol === "http:"), Number(local)))
  },
  config(client: boolean, redirect: boolean, listed = true, safe = true) {
    return bool(wasm.signin_config(Number(client), Number(redirect), Number(listed), Number(safe)))
  },
  setup(config: boolean, client: Pending = -1, secret = false) {
    return callOut((out, n) => wasm.signin_setup(Number(config), client, Number(secret), out, n)) as
      "inert" | "vault" | "auth_unavailable" | "ready"
  },
  profile(team: boolean, user: boolean, email: boolean, name: boolean) {
    return bool(wasm.signin_profile(Number(team), Number(user), Number(email), Number(name)))
  },
  identifier(nonce: boolean, length: number, alphabet: boolean) {
    return bool(wasm.signin_identifier(Number(nonce), length, Number(alphabet)))
  },
  selection(requested: boolean, listed: boolean) {
    return wasm.signin_selection(Number(requested), Number(listed))
  },
  state<P extends Pending = -1, V extends Pending = -1>(
    length: number, parts?: P, verified?: V,
  ) {
    return callOut((out, n) => wasm.signin_state(length, parts ?? -1, verified ?? -1, -1, -1, out, n)) as
      StateFailure | (P extends -1 ? "split" : V extends -1 ? "verify" : "parse")
  },
  payload(length: number, parsed: boolean, expired: boolean) {
    return callOut((out, n) => wasm.signin_state(length, 1, 1, Number(parsed), Number(expired), out, n)) as
      StateFailure | "valid"
  },
  start(allowed: boolean, reserved: Pending = -1) {
    return callOut((out, n) => wasm.signin_start(Number(allowed), reserved, out, n)) as
      "redirect_not_allowed" | "reserve" | "state_unavailable" | "signAuthorize"
  },
  callback<P extends Pending = -1>(allowed: boolean, echoed: boolean, bound?: P) {
    return callOut((out, n) => wasm.signin_callback(Number(allowed), Number(echoed), bound ?? -1, out, n)) as
      "redirect_not_allowed" | "redirect_mismatch" | "state_mismatch" | (P extends -1 ? "cookie" : "consume")
  },
  spent<P extends Pending = -1>(consumed: "ok" | "replayed" | "unavailable", error: boolean, code: boolean, exchanged?: P) {
    const result = { ok: 1, replayed: 0, unavailable: 2 }[consumed]
    return callOut((out, n) => wasm.signin_spent(result, Number(error), Number(code), exchanged ?? -1, out, n)) as
      "state_replayed" | "state_unavailable" | "provider_error" | "code_missing" | "exchange_failed" | (P extends -1 ? "exchange" : "tenant")
  },
  tenant(found: Pending) {
    return callOut((out, n) => wasm.signin_tenant(found, out, n)) as "tenancy_unavailable" | "team_unknown" | "lookup"
  },
  user(existing: boolean, verified: boolean) {
    return callOut((out, n) => wasm.signin_user(Number(existing), Number(verified), out, n)) as
      "session" | "create" | "email_unverified"
  },
  binding(agent: boolean, written: Pending = -1) {
    return callOut((out, n) => wasm.signin_binding(Number(agent), written, out, n)) as "write" | "done" | "bindingFailed"
  },
}
