import { bool, callOut, wasm, writeText } from "./runtime.js"

export interface BrowserTunnelWasmExports {
  browser_tunnel_plan(out: number, length: number): number
  browser_tunnel_env(host: number, credentials: number): 0 | 1 | 2
  browser_tunnel_hostname(pointer: number, length: number): number
  browser_tunnel_port(port: number): number
  browser_tunnel_token(bytes: number): number
  browser_tunnel_access(id: number, secret: number, idControl: number, secretControl: number): 0 | 1 | 2 | 3 | 4
}

type Plan = {
  port: 18765
  wait: 15000
  binary: "/usr/local/bin/cloudflared"
  file: string
  mode: number
  delay: number
  loopback: string
  command: readonly string[]
  url: string
  token: readonly ("write" | "chmod")[]
  start: readonly ["token", "spawn"]
  timeout: readonly ["kill", "reject"]
}

const plan: Plan = JSON.parse(callOut(wasm.browser_tunnel_plan))
for (const value of Object.values(plan)) Object.freeze(value)

// Access values must never enter shared Wasm scratch memory, even for printable().
function control(value: string | undefined): number {
  if (value === undefined) return 0
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 32 || code === 127) return 1
  }
  return 0
}

export const tunnel = Object.freeze({
  plan: Object.freeze(plan),
  environment(host: boolean, credentials: boolean) {
    const actions = ["disabled", "configure", "missing"] as const
    return actions[wasm.browser_tunnel_env(+host, +credentials)]
  },
  hostname(value: string) {
    const { pointer, length } = writeText(value)
    return bool(wasm.browser_tunnel_hostname(pointer, length))
  },
  port(value: number) {
    return typeof value === "number" && bool(wasm.browser_tunnel_port(value))
  },
  token: wasm.browser_tunnel_token,
  access(id: string | undefined, secret: string | undefined) {
    const actions = ["none", "partial", "id", "secret", "pair"] as const
    return actions[wasm.browser_tunnel_access(id?.length ?? -1, secret?.length ?? -1, control(id), control(secret))]
  },
  retry: wasm.browser_attachment_retry,
})
