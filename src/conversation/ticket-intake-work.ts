/**
 * Ticket intake admission inside the conversation Durable Object.
 *
 * The webhook verifies GitHub and forwards one normalized issue. This module
 * turns it into one ordinary queued turn, keeps a receipt so a redelivery is a
 * replay, and refuses an issue that does not belong to the bound workspace.
 *
 * Pure admission decisions — path, route/method/query precedence, storage keys,
 * receipt bodies, replay/prior dedupe, bound-repository gates and queue outcome
 * plans — run in blood/backend/ticket_intake_work.blood. TypeScript keeps URL
 * and JSON parsing, storage/store reads and writes, transaction/lock
 * orchestration, turn digesting and Response construction.
 */

import { ticketIntakeWorkBackend as backend } from "../blood/api-ticket-intake-work"
import type { TicketIntakeResponsePlanJson } from "../blood/api-ticket-intake-work"
import { parseTicketIntakeRecord, ticketIntakePrompt, ticketIntakeReceiptKey, type TicketIntake } from "../ticket-intake"
import type { ConversationStore } from "../state"
import { newTurn, turnDigest, type TurnRecord } from "../turns"


interface IntakeTransaction {
  get<T>(key: string): Promise<T | undefined>
  put(key: string, value: unknown): Promise<void>
}

/** The slice of Durable Object storage this admission uses. */
export interface TicketIntakeStorage {
  get<T>(key: string): Promise<T | undefined>
  transaction<T>(task: (txn: IntakeTransaction) => Promise<T>): Promise<T>
}

/** The admission slice this module needs, kept structural to stay testable. */
export interface TicketAdmissions {
  withLock<T>(task: () => Promise<T>): Promise<T>
  enqueueOwned(text: string, slack: undefined, options: { turn: TurnRecord }): Promise<{ kind: string }>
}

export interface TicketIntakePorts {
  storage: TicketIntakeStorage
  store: Pick<ConversationStore, "get">
  admissions: TicketAdmissions
  key?: string
}

function ticketIntakeResponse(plan: TicketIntakeResponsePlanJson): Response {
  if (!plan.json) {
    return new Response(null, plan.allow === null
      ? { status: plan.status }
      : { status: plan.status, headers: { allow: plan.allow } })
  }
  return Response.json(plan.body, { status: plan.status })
}

export function isTicketIntakePath(path: string): boolean {
  return backend.ticketIntakePath(path)
}

export async function handleTicketIntake(request: Request, ports: TicketIntakePorts): Promise<Response> {
  const issueQuery = request.method === "GET" ? new URL(request.url).searchParams.get("issue") : null
  const route = backend.ticketIntakeRequestPlan({ method: request.method, issueQuery })
  if (route.action === "reply") return ticketIntakeResponse(route.response)
  if (route.action === "lookup") {
    const storageKey = backend.ticketIntakeStorageKey({ receiptKey: ticketIntakeReceiptKey(route.issue) }).key
    const turnID = await ports.storage.get<string>(storageKey)
    return ticketIntakeResponse(backend.ticketIntakeLookupPlan({
      turnID: turnID ?? null,
      keyPresent: ports.key !== undefined,
      key: ports.key ?? null,
    }))
  }
  const intake = parseTicketIntakeRecord(await request.json().catch(() => undefined))
  if (!intake) return ticketIntakeResponse(backend.ticketIntakeInvalidRecordPlan())
  const storageKey = backend.ticketIntakeStorageKey({ receiptKey: ticketIntakeReceiptKey(intake.issue.number) }).key
  return admit(intake, storageKey, ports)
}

async function admit(intake: TicketIntake, storageKey: string, ports: TicketIntakePorts): Promise<Response> {
  const prompt = ticketIntakePrompt(intake)
  const keyPresent = ports.key !== undefined
  const key = ports.key ?? null
  return ports.admissions.withLock(() => ports.storage.transaction(async txn => {
    const prior = await txn.get<string>(storageKey)
    const priorPlan = backend.ticketIntakePriorPlan({ prior: prior ?? null, keyPresent, key })
    if (priorPlan.action === "reply") return ticketIntakeResponse(priorPlan.response)
    const state = await ports.store.get()
    const binding = backend.ticketIntakeBindingGate({ state, repository: intake.repository })
    if (binding.action === "reply") return ticketIntakeResponse(binding.response)
    const turn = newTurn({ delivery: "queue", state: "queued", digest: await turnDigest({ text: prompt, delivery: "ticket-intake" }) })
    const outcome = await ports.admissions.enqueueOwned(prompt, undefined, { turn })
    const enqueue = backend.ticketIntakeEnqueuePlan({ outcomeKind: outcome.kind })
    if (enqueue.action === "reply") return ticketIntakeResponse(enqueue.response)
    await txn.put(storageKey, turn.id)
    return ticketIntakeResponse(backend.ticketIntakeReceiptPlan({
      turnID: turn.id,
      keyPresent,
      key,
      replayed: false,
    }))
  }))
}
