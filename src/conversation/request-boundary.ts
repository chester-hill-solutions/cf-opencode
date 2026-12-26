import { workerRoutesBackend } from "../blood/api-worker-routes"
import { effects, reply } from "../blood/api-conversation-route"
import { parseOperatorReconciliationProposal, type OperatorReconciliationKind, type OperatorReconciliationProposal } from "../operator-reconciliation"
import { recoveryRequest, type RecoveryAction } from "../recovery"
import type { SlackEventRequest } from "./requests"

export function respond(stage: string, error?: string): Response {
  const { status, body, text } = reply(stage)
  if (text !== undefined) return new Response(text, { status })
  return Response.json(error === undefined ? body : { error }, { status })
}

type Result = Response | Promise<Response>
type Handler = () => Result | undefined

// Probe synchronously: even a pending promise owns the route. Only Blood's
// method effects read request.method (including a second read for POST).
export function dispatch(plan: readonly string[], handlers: Record<string, Handler>, request: Request, path?: string): Result {
  for (const action of plan) {
    if (action.endsWith("Method")) return dispatch(effects(action, path, request.method), handlers, request, path)
    const handle = handlers[action]
    if (!handle) return respond(action)
    const result = handle()
    if (result !== undefined && result !== null) return result
  }
  throw new Error("Incomplete conversation route")
}

export function gate(stage: string, yes: boolean): string {
  const [action] = effects(stage, undefined, undefined, yes)
  if (!action) throw new Error("Missing conversation decision")
  return action
}

export async function ordered(steps: readonly string[], handlers: Record<string, () => Promise<void | Response>>): Promise<Response> {
  const [step, ...rest] = steps
  if (!step) throw new Error("Incomplete conversation effects")
  const run = handlers[step]
  if (!run) return respond(step)
  const result = await run()
  if (!rest.length && result) return result
  return ordered(rest, handlers)
}

type SlackPorts = {
  workspacePending(): Promise<boolean>
  repairPending(): Promise<boolean>
  adapter(): {
    onEvent(input: SlackEventRequest): Promise<Response>
    postChunked(channel: string, text: string, threadTs?: string): Promise<void>
  }
}

export async function slackRequest(request: Request, ports: SlackPorts): Promise<Response> {
  const input = await request.json() as SlackEventRequest
  return dispatchSlack(input, ports)
}

async function dispatchSlack(input: SlackEventRequest, ports: SlackPorts): Promise<Response> {
  let action = gate("workspacePending", await ports.workspacePending())
  if (action === "command") action = gate(action, /^\s*(?:<@[^>]+>\s*)?!workspace(?:\s|$)/i.test(input.event.text ?? ""))
  if (action === "repairPending") action = gate(action, await ports.repairPending())
  if (action === "event") return ports.adapter().onEvent(input)
  const { notice, status, body } = reply(action)
  if (input.event.channel && notice) await ports.adapter().postChunked(input.event.channel, notice, input.replyTs).catch(() => {})
  return Response.json(body, { status })
}

export function previewKind(url: URL, preview: (kind: OperatorReconciliationKind) => Promise<Response>): Result {
  const kind = url.searchParams.get("kind")
  const action = gate("kind", workerRoutesBackend.workerRouteStep("previewKind", kind ?? ""))
  return action === "preview" ? preview(kind as OperatorReconciliationKind) : respond(action)
}

export async function operatorRequest(request: Request, run: (body: unknown) => Result): Promise<Response> {
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return respond("badJson")
  }
  return run(body)
}

export function applyPlan(stage: "upgrade" | "cutover", body: unknown, apply: (plan: { expectedPlanID: string }) => Promise<Response>): Result {
  const record = body !== null && typeof body === "object" && !Array.isArray(body) ? body : undefined
  let action = gate(stage, Boolean(record))
  if (action === "singleField" && record) action = gate(action, Object.keys(record).length === 1)
  const plan = record as { expectedPlanID?: unknown } | undefined
  if (action === "checkPlan") action = gate(action, typeof plan?.expectedPlanID === "string" && workerRoutesBackend.workerRouteStep("planID", `${plan.expectedPlanID}`))
  return action === "apply" ? apply(body as { expectedPlanID: string }) : respond(action)
}

export function reconcile(body: unknown, apply: (proposal: OperatorReconciliationProposal) => Promise<Response>): Result {
  const parsed = parseOperatorReconciliationProposal(body)
  const action = gate("reconcile", parsed.ok)
  if (action === "apply" && parsed.ok) return apply(parsed.value)
  return respond(action, parsed.ok ? undefined : parsed.error)
}

export function recover(body: unknown, act: (action: RecoveryAction, id: string) => Promise<Response>): Result {
  const parsed = recoveryRequest(body)
  const action = gate("recover", Boolean(parsed))
  return action === "apply" && parsed ? act(parsed.action, parsed.expectedSnapshotID) : respond(action)
}
