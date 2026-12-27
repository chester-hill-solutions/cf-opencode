import { ticketIntakeBackend as backend } from "./blood/api-ticket-intake.js"

/**
 * A newly opened GitHub issue that starts one triage turn in an intake
 * conversation.
 *
 * The issue is untrusted prose. Only bounded identity fields are normalized
 * here; the body moves as data into the prompt and never selects a route, a
 * tool, or a repository.
 */

export const TICKET_INTAKE_WEBHOOK_PATH = "/api/webhooks/github/tickets"
export const TICKET_INTAKE_ADMISSION_PATH = "/ticket-intake/admit"
export const TICKET_INTAKE_PREFIX = "ticket-intake:"
/** Default conversation that runs triage turns when no key is configured. */
export const TICKET_INTAKE_CONVERSATION = "ticket-intake"
export const TICKET_TITLE_LIMIT = 256
export const TICKET_BODY_LIMIT = 16_000
export const TICKET_LOGIN_LIMIT = 64
export const TICKET_LABEL_LIMIT = 64

export interface TicketIssue {
  number: number
  title: string
  body: string
  url: string
  author: string
  labels: string[]
}

export interface TicketIntake {
  repository: string
  repositoryID: number
  issue: TicketIssue
}

/** One conversation receipt per issue keeps a GitHub redelivery from re-triaging. */
export function ticketIntakeReceiptKey(number: number): string {
  return backend.ticketIntakeReceiptKey(number)
}

/** Accept only `https://github.com/owner/name`, case-insensitively. */
export function normalizeRepository(value: string): string | undefined {
  return backend.normalizeRepository(value)
}

/** Normalize one `issues.opened` delivery for the configured repository. */
export function parseTicketIntake(value: unknown, repository: string): TicketIntake | undefined {
  return backend.ticketIntakeParse(value, repository)
}

/** Revalidate the forwarded record at the conversation boundary. */
export function parseTicketIntakeRecord(value: unknown): TicketIntake | undefined {
  return backend.ticketIntakeParse(value)
}

export function ticketIssueJSON(intake: TicketIntake): string {
  return backend.ticketIntakeRender(intake, false)
}

export function ticketIntakePrompt(intake: TicketIntake): string {
  return backend.ticketIntakeRender(intake, true)
}
