import { bool, callOut, wasm } from "./runtime.js"

export interface BrowserAttachmentWasmExports {
  browser_environment_scope(enabled: number, container: number): 0 | 1 | 2
  browser_environment_default(scope: number, tunnel: number, binary: number): number
  browser_mcp_configured(length: number): number
  browser_attachment_plans(out: number, length: number): number
  browser_attachment_start(enabled: number, present: number, required: number): 0 | 1 | 2 | 3
  browser_attachment_mode(empty: number, headless: number, headed: number): 0 | 1 | 2
  browser_attachment_transport(directory: number, tcp: number): 0 | 1 | 2
  browser_attachment_tcp(separator: number, port: number, whitespace: number): number
  browser_attachment_private(mode: number): number
  browser_attachment_pid(pid: number): number
  browser_attachment_inside(empty: number, dots: number, absolute: number): number
  browser_attachment_mount(matches: number, exists: number): number
  browser_attachment_timeout(ms: number): number
  browser_attachment_delay(ms: number): number
  browser_attachment_retry(now: number, deadline: number): number
}

type PathCheck = "absolute" | "stat" | "file" | "directory" | "execute" | "private"
type Plans = {
  mcp: PathCheck[]
  support: PathCheck[]
  token: PathCheck[]
  discovery: ("version" | "scope" | "pid" | "absolute" | "mount" | "inside" | "stat" | "socket" | "canonical")[]
  defaultMcp: string
  supportFlag: string
  tcpFlag: string
  tokenFlag: string
}

const plans: Plans = JSON.parse(callOut(wasm.browser_attachment_plans))
for (const plan of Object.values(plans)) Object.freeze(plan)

export const attachment = Object.freeze({
  plans: Object.freeze(plans),
  configured(length: number) {
    return bool(wasm.browser_mcp_configured(length))
  },
  environmentScope(enabled: boolean, container: boolean) {
    return wasm.browser_environment_scope(+enabled, +container)
  },
  environmentDefault(scope: number, tunnel: boolean, binary: boolean) {
    return bool(wasm.browser_environment_default(scope, +tunnel, +binary))
  },
  start(enabled: boolean, present: boolean, required: boolean) {
    const actions = ["disabled", "inspect", "missing", "required"] as const
    return actions[wasm.browser_attachment_start(+enabled, +present, +required)]
  },
  mode(empty: boolean, headless: boolean, headed: boolean) {
    const modes = [undefined, "headless", "headed"] as const
    return modes[wasm.browser_attachment_mode(+empty, +headless, +headed)]
  },
  transport(directory: boolean, tcp: boolean) {
    const transports = [undefined, "support-dir", "tcp"] as const
    return transports[wasm.browser_attachment_transport(+directory, +tcp)]
  },
  tcp(separator: number, port: number, whitespace: boolean) {
    return bool(wasm.browser_attachment_tcp(separator, port, +whitespace))
  },
  privateFile: wasm.browser_attachment_private,
  pid: wasm.browser_attachment_pid,
  inside(empty: boolean, dots: boolean, absolute: boolean) {
    return bool(wasm.browser_attachment_inside(+empty, +dots, +absolute))
  },
  remap(matches: boolean, exists: boolean) {
    return bool(wasm.browser_attachment_mount(+matches, +exists))
  },
  timeout: wasm.browser_attachment_timeout,
  delay: wasm.browser_attachment_delay,
  retry: wasm.browser_attachment_retry,
})
