/**
 * Ticket intake admission inside the conversation Durable Object.
 *
 * The webhook verifies GitHub and forwards one normalized issue. This module
 * turns it into one ordinary queued turn, keeps a receipt so a redelivery is a
 * replay, and refuses an issue that does not belong to the bound workspace.
 */

import { TICKET_INTAKE_ADMISSION_PATH, parseTicketIntakeRecord, ticketIntakePrompt, ticketIntakeReceiptKey, type TicketIntake } from "../ticket-intake"
import type { ConversationState, ConversationStore } from "../state"
import { newTurn, turnDigest, type TurnRecord } from "../turns"


const TURN_PREFIX = "ticketIntakeTurn:"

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

export function isTicketIntakePath(path: string): boolean {
  return path === TICKET_INTAKE_ADMISSION_PATH
}

function receipt(key: string | undefined, turnID: string, replayed = false): Response {
  return Response.json({ conversationKey: key, turnID, ...(replayed ? { replayed } : {}) }, { status: 202 })
}

export async function handleTicketIntake(request: Request, ports: TicketIntakePorts): Promise<Response> {
  if (request.method === "GET") {
    const number = Number(new URL(request.url).searchParams.get("issue"))
    if (!Number.isSafeInteger(number) || number <= 0) return new Response(null, { status: 400 })
    const turnID = await ports.storage.get<string>(TURN_PREFIX + ticketIntakeReceiptKey(number))
    return turnID ? receipt(ports.key, turnID, true) : new Response(null, { status: 404 })
  }
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "GET, POST" } })
  const intake = parseTicketIntakeRecord(await request.json().catch(() => undefined))
  if (!intake) return new Response(null, { status: 400 })
  return admit(intake, ports)
}

function boundRepository(state: ConversationState): string | undefined {
  if (state.slack || state.slackEngaged || state.transport === "slack") return
  return state.workspaceRepository?.repository
}

async function admit(intake: TicketIntake, ports: TicketIntakePorts): Promise<Response> {
  const storageKey = TURN_PREFIX + ticketIntakeReceiptKey(intake.issue.number)
  const prompt = ticketIntakePrompt(intake)
  return ports.admissions.withLock(() => ports.storage.transaction(async txn => {
    const prior = await txn.get<string>(storageKey)
    if (prior) return receipt(ports.key, prior, true)
    const state = await ports.store.get()
    if (boundRepository(state) !== intake.repository) return new Response(null, { status: 409 })
    const turn = newTurn({ delivery: "queue", state: "queued", digest: await turnDigest({ text: prompt, delivery: "ticket-intake" }) })
    const outcome = await ports.admissions.enqueueOwned(prompt, undefined, { turn })
    if (outcome.kind !== "enqueued") return new Response(null, { status: 503 })
    await txn.put(storageKey, turn.id)
    return receipt(ports.key, turn.id)
  }))
}
