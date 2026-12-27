import type { ContainerPort } from "../opencode"
import { workspacePreflightRouteBackend as backend } from "../blood/api-workspace-preflight-route"
import type { WorkspacePreflightFeedback } from "../workspace-preflight"
import { readWorkspaceCheckBytes } from "./workspace-checks"

type PreflightPorts = {
  warm(): boolean
  running(): boolean
  controlToken(): string | undefined
  control(token: string): ContainerPort
  useWarm<T>(task: () => Promise<T>): Promise<T>
  feedback(): WorkspacePreflightFeedback | null
}

interface ReplyPlan {
  status: number
  cacheControl: string
  body: string
  allow: string
}

function replyPlan(plan: ReplyPlan): Response {
  const headers: Record<string, string> = {}
  if (plan.allow) headers.allow = plan.allow
  if (plan.cacheControl) headers["cache-control"] = plan.cacheControl
  return Response.json(JSON.parse(plan.body), { status: plan.status, headers })
}

export async function workspacePreflightRoute(request: Request, ports: PreflightPorts): Promise<Response> {
  const route = backend.workspacePreflightRoute({ method: request.method })
  if (route.action !== "inspect") return replyPlan(route)
  // A verified warm runtime already has its control token; never create one here.
  const warm = ports.warm()
  const controlToken = warm ? ports.controlToken() ?? "" : ""
  const gate = backend.workspacePreflightGate({ warm, controlToken })
  if (gate.action !== "proceed") return replyPlan(gate)
  try {
    return await ports.useWarm(async () => {
      const control = backend.workspacePreflightControlPlan()
      const response = await ports.control(ports.controlToken() ?? "").fetch(control.url, {
        method: control.method, signal: AbortSignal.timeout(control.timeoutMs), redirect: control.redirect,
      })
      // Retain the borrow: a stop or handoff must not overlap a live inspection.
      const body = response.body
        ? new Uint8Array(await readWorkspaceCheckBytes(response.body, control.maxBodyBytes, control.readTimeoutMs))
        : null
      const headers = new Headers(response.headers)
      headers.set("cache-control", control.cacheControl)
      const responseGate = backend.workspacePreflightResponseGate({ status: response.status, bodyPresent: body !== null })
      if (responseGate.action === "parse" && body !== null) {
        const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body))
        const classification = backend.workspacePreflightResponseClassify({ value: value ?? null })
        if (classification.action === "validate") {
          // The container knows the checkout; only the Worker knows this conversation's feedback gate.
          const plan = backend.workspacePreflightResponsePlan({ value: value ?? null, feedback: ports.feedback() })
          if (plan.action === "error") throw new Error(plan.error)
          if (plan.action === "report") {
            headers.delete("content-length")
            headers.set("content-type", plan.contentType)
            return new Response(plan.body, { status: response.status, statusText: response.statusText, headers })
          }
        }
      }
      return new Response(body, { status: response.status, statusText: response.statusText, headers })
    })
  } catch {
    const warm = ports.warm()
    const running = warm ? ports.running() : false
    return replyPlan(backend.workspacePreflightFailure({ warm, running }))
  }
}
