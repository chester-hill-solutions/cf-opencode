import { backend } from "./blood/backend"
import type { Form, FormField } from "./slack-forms"

/**
 * Caller-facing pending interactions (R1-4a D4).
 *
 * Permissions already live in state as request ids; questions live in the
 * runtime until answered. The projection is pure so the HTTP route, and later
 * the MCP `questions` tool, describe them the same way. The projection runs
 * in blood/backend/questions.blood.
 */

interface PendingInteraction {
  id: string
  prompt: string
  options: string[]
  /** Turn that is blocked on this answer, when one is active. */
  turnID?: string
}

export type QuestionField = Pick<FormField,
  "key" | "type" | "title" | "description" | "required" | "options" | "custom" | "when" | "default" |
  "minimum" | "maximum" | "minItems" | "maxItems" | "minLength" | "maxLength" | "placeholder"
>

export type PendingQuestion = PendingInteraction & (
  { kind: "permission" } | { kind: "question"; fields: QuestionField[] }
)

/** The three decisions the existing permission route already accepts. */
export const PERMISSION_OPTIONS = ["once", "always", "reject"] as const

export interface PendingInteractionSummary {
  id: string
  action: string
  resources: string[]
}

export function projectQuestions(input: {
  forms?: Form[]
  permissions?: PendingInteractionSummary[]
  turnID?: string
}): PendingQuestion[] {
  return backend.projectQuestions<PendingQuestion[]>(input)
}
