import type { ContainerPort } from "../opencode"
import { readWorkspaceCheckBytes } from "./workspace-checks"

type PreflightPorts = {
  warm(): boolean
  running(): boolean
  controlToken(): string | undefined
  control(token: string): ContainerPort
  useWarm<T>(task: () => Promise<T>): Promise<T>
}

const notRunning = () => Response.json({
  error: "WORKSPACE_NOT_RUNNING",
  code: "WORKSPACE_NOT_RUNNING",
  message: "Workspace inspection requires an already running workspace. Use the existing message/start workflow first.",
}, { status: 409, headers: { "cache-control": "no-store" } })

export async function workspacePreflightRoute(request: Request, ports: PreflightPorts): Promise<Response> {
  if (request.method !== "GET") return Response.json({ error: "method not allowed" }, { status: 405, headers: { allow: "GET" } })
  // A verified warm runtime already has its control token; never create one here.
  if (!ports.warm() || !ports.controlToken()) return notRunning()
  try {
    return await ports.useWarm(async () => {
      const response = await ports.control(ports.controlToken() ?? "").fetch("http://container/workspace/preflight", {
        method: "GET", signal: AbortSignal.timeout(10_000), redirect: "manual",
      })
      // Retain the borrow: a stop or handoff must not overlap a live inspection.
      const body = response.body ? new Uint8Array(await readWorkspaceCheckBytes(response.body, 256 * 1024, 10_000)) : null
      const headers = new Headers(response.headers)
      headers.set("cache-control", "no-store")
      return new Response(body, { status: response.status, statusText: response.statusText, headers })
    })
  } catch {
    if (!ports.warm() || !ports.running()) return notRunning()
    return Response.json({ error: "WORKSPACE_PREFLIGHT_UNAVAILABLE", code: "WORKSPACE_PREFLIGHT_UNAVAILABLE", message: "Workspace inspection is unavailable; retry later." }, {
      status: 503, headers: { "cache-control": "no-store" },
    })
  }
}
