import { bool, callOut, wasm, writePair, writeText } from "./runtime.js"

type Match = (a: number, al: number, b: number, bl: number) => number
export interface CredentialBrokerWasmExports {
  credential_method_matches: Match
  credential_path_matches: Match
  credential_audit_limit(limit: number): number
  credential_audit_excess(count: number): number
  credential_operations(out: number, length: number): number
  credential_defaults(out: number, length: number): number
  credential_auth(pointer: number, length: number): 0 | 1 | 2 | 3
  credential_redirect(status: number, upper: number): number
  credential_body(size: number, pointer: number, length: number): 0 | 1 | 2
  credential_header(known: number, size: number): number
  credential_target(sameOrigin: number, username: number, password: number): number
}

interface Defaults {
  auditPrefix: string
  defaultHistory: number
  keyWidth: number
  envelope: number
  routeErrors: Record<"large" | "json" | "name", [number, string]>
  errors: Record<"provider" | "method" | "path" | "headers" | "header" | "body" | "large" | "forbiddenBody" | "request" | "origin" | "oauth" | "unsupported" | "missing" | "malformed" | "response" | "timeout" | "redirect" | "unknown" | "fetch", [number, string]>
  denied: number
  failure: number
  failureMessage: string
  maxProvider: number
  maxMethod: number
  maxPath: number
  maxHeaders: number
  maxResponse: number
  fetchMs: number
  readMs: number
  methods: string[]
  headers: string[]
  defaultMethod: string
  unknown: string
  invalid: string
  mime: string
  redirect: "manual"
}

function matches(rule: string, value: string, invoke: Match) {
  const p = writePair(rule, value)
  return bool(invoke(p.firstPointer, p.firstLength, p.secondPointer, p.secondLength))
}

export function credentialOperationTable() {
  type Rule = { method: string; path: string }
  type Rules = [Rule, ...Rule[]]
  const table: Record<"resend" | "github" | "cloudflare", Rules> = JSON.parse(callOut(wasm.credential_operations))
  // Restore the shared READ object from the public TypeScript table.
  table.github[0] = table.cloudflare[0] = table.resend[0]
  return table
}

const styles = ["unsupported", "bearer", "header", "oauth2"] as const
export const credentialPolicy = {
  historyLimit: wasm.credential_audit_limit,
  excess: wasm.credential_audit_excess,
  defaults: JSON.parse(callOut(wasm.credential_defaults)) as Defaults,
  method: (rule: string, method: string) => rule !== "*" && matches(rule, method, wasm.credential_method_matches),
  path: (rule: string, pathname: string) => matches(rule, pathname, wasm.credential_path_matches),
  redirect: (response: Response) => bool(wasm.credential_redirect(response.status, 0)) && bool(wasm.credential_redirect(response.status, 1)),
  auth(style: string) {
    const { pointer, length } = writeText(typeof style === "string" ? style : "")
    return styles[wasm.credential_auth(pointer, length)]
  },
  target: (url: URL, base: URL) => bool(wasm.credential_target(+(url.origin === base.origin), +!!url.username, +!!url.password)),
  header: (known: boolean, value: unknown): value is string => bool(wasm.credential_header(+known, typeof value === "string" ? value.length : -1)),
  body(size: number, method: string) {
    const { pointer, length } = writeText(method)
    return ([undefined, "large", "forbiddenBody"] as const)[wasm.credential_body(size, pointer, length)]
  },
}
