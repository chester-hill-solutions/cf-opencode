import type { WorkspaceCheckCollectorReplyJson as Reply } from "./api-workspace-check-collector.js"
import { callOut, callText, wasm } from "./runtime.js"

type Forward = { path: string; mismatch: string }

export const workspaceProjectSetupIngressBackend = {
  projectSetupIngressRoute(pathname: string): string | undefined {
    const raw = callText(wasm.project_setup_ingress_route, pathname)
    return raw ? JSON.parse(raw) as string : undefined
  },
  projectSetupIngressAccess(authorized: boolean, method: string): Reply | null {
    return JSON.parse(callText((p, l, o, n) => wasm.project_setup_ingress_access(+authorized, p, l, o, n), method)) as Reply | null
  },
  projectSetupIngressKey(configured: boolean, raw: string): Reply | string {
    return JSON.parse(callText((p, l, o, n) => wasm.project_setup_ingress_key(+configured, p, l, o, n), raw)) as Reply | string
  },
  projectSetupIngressReport<T extends boolean>(present: T, collector = false, approval = false): T extends true ? Reply | Forward : Reply {
    const text = callOut((o, n) => wasm.project_setup_ingress_report(+present, +collector, +approval, o, n))
    return JSON.parse(text) as T extends true ? Reply | Forward : Reply
  },
  projectSetupIngressUnavailable(): Reply {
    return JSON.parse(callOut(wasm.project_setup_ingress_unavailable)) as Reply
  },
}
