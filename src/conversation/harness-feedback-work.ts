import { harnessFeedbackWorkBackend as backend } from "../blood/api-harness-feedback-work"
import { currentFeedbackApproval, type FeedbackApproval, type FeedbackLookup } from "../harness-feedback-github"
import { handleTicketIntake } from "./ticket-intake-work"
import { handleAgentTool, type AgentToolPorts } from "./agent-tools"
import { logEvent } from "../log"
import type { ConversationStore } from "../state"
import { newTurn, turnDigest } from "../turns"
import type { WorkspaceRepositorySelection } from "../workspace-repository"
import type { ConversationAdmissions } from "./admissions"

const TURN_RECEIPT = "harnessFeedbackTurn"
const PENDING_VERIFICATION = "harnessFeedbackVerification"

type AdmissionPorts = {
  storage: DurableObjectStorage
  store: Pick<ConversationStore, "get">
  admissions: Pick<ConversationAdmissions, "withLock" | "enqueueOwned">
  key?: string
}

type Delivery = FeedbackApproval & { selection: WorkspaceRepositorySelection }
type Retry = Extract<FeedbackLookup, { retryAfterMs: number }>
type Pending = { id: string; delivery: Delivery; attempt: number; dueAt: number; expiresAt: number }
type VerificationPorts = AdmissionPorts & {
  schedule(at: number): Promise<void>
  configuration(): { repository: string; baseBranch: string; token?: string } | undefined
  agent?: AgentToolPorts
}

function admittedResponse(plan: { status: number; body: unknown }): Response {
  return plan.body === null ? new Response(null, { status: plan.status }) : Response.json(plan.body, { status: plan.status })
}

function deliveryAuthorization(delivery: Delivery, expectedKey: string | undefined) {
  const plan = backend.harnessFeedbackDelivery({ delivery, expectedKey: expectedKey ?? null })
  if (!plan.ok) {
    // Preserve the native property-access TypeError for malformed delivery shapes.
    void delivery.repositoryID
    void delivery.issue.number
    throw new TypeError("Invalid harness feedback delivery.")
  }
  return plan
}

export function isHarnessFeedbackWorkPath(path: string): boolean {
  return backend.harnessFeedbackWorkPath({ path })
}

/** Issue work shares one runtime path: feedback approval, ticket intake, and agent tools. */
export function isIssueWorkPath(path: string): boolean {
  return backend.harnessFeedbackIssueWorkPath({ path })
}

export function handleIssueWork(request: Request, ports: VerificationPorts): Promise<Response> {
  const path = new URL(request.url).pathname
  const plan = backend.harnessFeedbackIssueWorkAction({
    path,
    keyPresent: ports.key !== undefined,
    key: ports.key ?? "",
    hasAgent: Boolean(ports.agent),
  })
  if (plan.action === "ticket") return handleTicketIntake(request, ports)
  if (plan.action === "agent_tools") {
    return ports.agent ? handleAgentTool(request, path, ports.agent) : Promise.resolve(new Response(null, { status: plan.status || 503 }))
  }
  if (plan.action === "feedback") return handleHarnessFeedbackWork(request, ports)
  return Promise.resolve(admittedResponse(plan))
}

export function handleHarnessFeedbackWork(request: Request, ports: VerificationPorts): Promise<Response> {
  const route = backend.harnessFeedbackWorkRoute({ path: new URL(request.url).pathname })
  return route.action === "defer" ? deferHarnessFeedback(request, ports) : admitHarnessFeedback(request, ports)
}

export async function admitHarnessFeedback(request: Request, ports: AdmissionPorts): Promise<Response> {
  const gate = backend.harnessFeedbackMethodGate({ route: "admit", method: request.method })
  if (gate.action === "reject") return new Response(null, { status: gate.status })
  if (gate.action === "get") {
    const turnID = await ports.storage.get<string>(TURN_RECEIPT)
    const plan = backend.harnessFeedbackGetPlan({ key: ports.key ?? null, turnID: turnID ?? null })
    return admittedResponse(plan)
  }
  return enqueueFeedback(await request.json() as Delivery, ports)
}

async function enqueueFeedback(delivery: Delivery, ports: AdmissionPorts, verificationID?: string): Promise<Response> {
  const authorization = deliveryAuthorization(delivery, ports.key)
  if (!authorization.matches) return new Response(null, { status: authorization.status })
  const key = authorization.key
  const prompt = authorization.prompt
  const turn = newTurn({ delivery: "queue", state: "queued", digest: await turnDigest({ text: prompt, delivery: "harness-feedback" }) })

  return ports.admissions.withLock(() => ports.storage.transaction(async txn => {
    const prior = await txn.get<string>(TURN_RECEIPT)
    const priorPlan = backend.harnessFeedbackPriorPlan({ key, turnID: prior ?? null })
    if (priorPlan.done) return admittedResponse(priorPlan)
    const verificationIDInput = verificationID ?? null
    if (backend.harnessFeedbackVerificationRequired({ verificationID: verificationIDInput })) {
      const pending = await txn.get<Pending>(PENDING_VERIFICATION)
      const gate = backend.harnessFeedbackVerificationGate({
        verificationID: verificationIDInput,
        pending: pending ?? null,
      })
      if (!gate.allowed) return new Response(null, { status: gate.status })
    }
    const current = await ports.store.get()
    const workspace = backend.harnessFeedbackWorkspaceGate({ state: current, selection: delivery.selection })
    if (!workspace.allowed) return new Response(null, { status: workspace.status })
    const outcome = await ports.admissions.enqueueOwned(prompt, undefined, { turn })
    const admission = backend.harnessFeedbackEnqueueGate({ outcome })
    if (!admission.accepted) return new Response(null, { status: admission.status })
    await txn.put(TURN_RECEIPT, turn.id)
    await txn.delete(PENDING_VERIFICATION)
    const receipt = backend.harnessFeedbackReceiptPlan({ key, turnID: turn.id })
    return Response.json(receipt.body, { status: receipt.status })
  }))
}

export async function deferHarnessFeedback(request: Request, ports: VerificationPorts): Promise<Response> {
  const gate = backend.harnessFeedbackMethodGate({ route: "defer", method: request.method })
  if (gate.action === "reject") return new Response(null, { status: gate.status })
  const { retryAfterMs, status, ...delivery } = await request.json() as Delivery & Retry
  const authorization = deliveryAuthorization(delivery, ports.key)
  if (!authorization.matches) return new Response(null, { status: authorization.status })
  const key = authorization.key
  return ports.admissions.withLock(() => ports.storage.transaction(async txn => {
    const turnID = await txn.get<string>(TURN_RECEIPT)
    const priorPlan = backend.harnessFeedbackPriorPlan({ key, turnID: turnID ?? null })
    if (priorPlan.done) return admittedResponse(priorPlan)
    const prior = await txn.get<Pending>(PENDING_VERIFICATION)
    const now = Date.now()
    const reuse = backend.harnessFeedbackPendingReuse({ prior: prior ?? null, delivery, now })
    let pending: Pending
    if (reuse && prior) {
      pending = prior
    } else {
      const pendingPlan = backend.harnessFeedbackPendingNew({ delivery, retryAfterMs, now, newId: crypto.randomUUID() })
      pending = pendingPlan.pending as Pending
    }
    const response = backend.harnessFeedbackDeferResponse({ key, pending, reuse, status: status ?? null })
    await txn.put(PENDING_VERIFICATION, pending)
    await ports.schedule(pending.dueAt)
    logEvent(response.log.event, response.log.fields)
    return Response.json(response.body, { status: response.status })
  }))
}

export async function verifyDeferredHarnessFeedback(ports: VerificationPorts): Promise<{ rescheduleAt: number } | undefined> {
  const pending = await ports.storage.get<Pending>(PENDING_VERIFICATION)
  if (!pending) return undefined
  const configuration = ports.configuration()
  const entry = backend.harnessFeedbackVerifyEntry({
    pending,
    configuration: configuration ? { repository: configuration.repository, baseBranch: configuration.baseBranch } : null,
    key: ports.key ?? null,
    now: Date.now(),
  })
  if (entry.action === "advance") return advanceVerification(ports, pending)
  if (entry.action === "reschedule") {
    return entry.rescheduleAt === null ? undefined : { rescheduleAt: entry.rescheduleAt }
  }
  if (!configuration) return advanceVerification(ports, pending)
  const lookup = await currentFeedbackApproval(configuration.repository, configuration.token, pending.delivery)
  const decision = backend.harnessFeedbackLookupPlan({ lookup })
  if (decision.action === "admit") return admitVerifiedFeedback(ports, pending)
  return advanceVerification(ports, pending, decision.retry ?? undefined)
}

async function admitVerifiedFeedback(ports: VerificationPorts, pending: Pending) {
  const admitted = await enqueueFeedback(pending.delivery, ports, pending.id)
  await admitted.body?.cancel().catch(() => {})
  const retryPlan = backend.harnessFeedbackAdmitRetry({ status: admitted.status })
  return advanceVerification(ports, pending, retryPlan.retry ?? undefined)
}

async function advanceVerification(ports: VerificationPorts, pending: Pending, retry?: Retry): Promise<{ rescheduleAt: number } | undefined> {
  return ports.storage.transaction(async txn => {
    const latest = await txn.get<Pending>(PENDING_VERIFICATION)
    const plan = backend.harnessFeedbackAdvancePlan({
      pending,
      latest: latest ?? null,
      retry: retry ?? null,
      now: Date.now(),
    })
    if (plan.write) await txn.put(PENDING_VERIFICATION, plan.record as Pending)
    else if (plan.delete) await txn.delete(PENDING_VERIFICATION)
    if (plan.log !== null) logEvent(plan.log.event, plan.log.fields)
    if (!plan.reschedule || plan.rescheduleAt === null) return undefined
    return { rescheduleAt: plan.rescheduleAt }
  })
}
