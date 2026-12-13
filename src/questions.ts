import { visibleFields, type Form, type FormField } from "./slack-forms"
import { ALLOW_REPOSITORY_INSPECTION, REPOSITORY_INSPECTION, USE_REPOSITORY_TOOLS } from "./repository-inspection"

/**
 * Caller-facing pending interactions (R1-4a D4).
 *
 * Permissions already live in state as request ids; questions live in the
 * runtime until answered. The projection is pure so the HTTP route, and later
 * the MCP `questions` tool, describe them the same way.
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

/** Longest denial note carried into the runtime; the prompt is not a chat message. */
export const PERMISSION_FEEDBACK_MAX = 500

/** The three decisions the existing permission route already accepts. */
export const PERMISSION_OPTIONS = ["once", "always", "reject"] as const

export interface PendingInteractionSummary {
  id: string
  action: string
  resources: string[]
}

function permissionPrompt(permission: PendingInteractionSummary): string {
  const resources = permission.resources.filter(Boolean)
  return resources.length
    ? `${permission.action}: ${resources.join(", ")}`
    : permission.action
}

function permissionOptions(action: string, turnID: string | undefined): string[] {
  if (turnID && action === REPOSITORY_INSPECTION) return ["once", ALLOW_REPOSITORY_INSPECTION, "reject"]
  if (turnID && action === "shell") return [...PERMISSION_OPTIONS, USE_REPOSITORY_TOOLS]
  return [...PERMISSION_OPTIONS]
}

function formOptions(fields: QuestionField[]): string[] {
  const options = fields.flatMap((field) => field.options?.map((option) => option.value) ?? [])
  // A free-text question has no enumerated answer; naming its fields is more
  // useful to a caller than reporting an empty option list.
  return options.length ? options : fields.map((field) => field.key)
}

/** The browser gets field definitions, without form metadata, hidden fields or external URLs. */
function questionField(field: FormField): QuestionField {
  const { key, type, title, description, required, options, custom, when,
    minimum, maximum, minItems, maxItems, minLength, maxLength, placeholder } = field
  return {
    key, type, title, description, required, custom, minimum, maximum,
    minItems, maxItems, minLength, maxLength, placeholder,
    default: field.default,
    options: options?.map(({ value, label, description }) => ({ value, label, description })),
    when: when?.map(({ key, op, value }) => ({ key, op, value })),
  }
}

export function projectQuestions(input: {
  forms?: Form[]
  permissions?: PendingInteractionSummary[]
  turnID?: string
}): PendingQuestion[] {
  const turn = input.turnID ? { turnID: input.turnID } : {}
  const forms = (input.forms ?? []).map((form) => {
    const fields = visibleFields(form).map(questionField)
    return { id: form.id, kind: "question" as const, prompt: form.title, options: formOptions(fields), fields, ...turn }
  })
  const permissions = (input.permissions ?? []).map((permission) => ({
    id: permission.id,
    kind: "permission" as const,
    prompt: permissionPrompt(permission),
    options: permissionOptions(permission.action, input.turnID),
    ...turn,
  }))
  // A form id and a permission id are both runtime-owned UUIDs; a duplicate
  // would mean the same interaction was reported twice, so keep the first.
  const seen = new Set<string>()
  return [...forms, ...permissions].filter((question) => {
    if (seen.has(question.id)) return false
    seen.add(question.id)
    return true
  })
}
