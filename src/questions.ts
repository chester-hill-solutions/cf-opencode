import { turnsBackend as backend } from "./blood/api-turns"
import { isSecretField, type Form, type FormField } from "./slack-forms"
import { ALLOW_REPOSITORY_INSPECTION, REPOSITORY_INSPECTION, repositoryInspectionRequest } from "./repository-inspection"

/**
 * Caller-facing pending interactions (R1-4a D4).
 *
 * Permissions already live in state as request ids; questions live in the
 * runtime until answered. The projection is pure so the HTTP route, and later
 * the MCP `questions` tool, describe them the same way.
 */

export interface WorkExtension {
  id: string
  turnID: string
  minutes: 15 | 30
  status: "pending" | "granted" | "declined" | "unavailable"
  activeLimitMs: number
  wallLimitMs: number
}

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
  { kind: "permission"; action?: string; save?: string[] } | { kind: "question"; fields: QuestionField[] }
)

/** Longest denial note carried into the runtime; the prompt is not a chat message. */
export const PERMISSION_FEEDBACK_MAX = 500

/** Optional client token that makes one answer retry distinguishable from a lost or competing answer. */
export const ANSWER_IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9:_-]{1,128}$/
export function validAnswerIdempotencyKey(value: unknown): value is string {
  return typeof value === "string" && ANSWER_IDEMPOTENCY_KEY_PATTERN.test(value)
}

/** The three decisions the existing permission route already accepts. */
export const PERMISSION_OPTIONS = ["once", "always", "reject"] as const

export interface PendingInteractionSummary {
  id: string
  action: string
  resources: string[]
  save?: string[]
  metadata?: Record<string, unknown>
}

/** Internal Worker-to-conversation marker. Never copied from the incoming request. */
export const BROWSER_QUESTIONS_HEADER = "x-aboiteau-browser-questions"
export type BrowserQuestionAccess = "manager" | "work"

export interface BrowserPermissionScope {
  canPersist: boolean
  repositoryActions: boolean
}

/** OpenCode saves the entire list as project rules. Never display or grant just a subset. */
function visiblePattern(value: string): boolean {
  return typeof value === "string" && !!value.trim() && !/[\p{Cc}\p{Cf}]/u.test(value)
}

function projectPatterns({ action, save }: PendingInteractionSummary) {
  if (action === REPOSITORY_INSPECTION || !visiblePattern(action)) return
  return Array.isArray(save) && save.length && save.every(visiblePattern) ? save : undefined
}

export function browserPermission(permission: PendingInteractionSummary, scope: BrowserPermissionScope) {
  const { action } = permission
  const save = scope.canPersist ? projectPatterns(permission) : undefined
  // The Blood ABI uses turn presence to select repository actions.
  const options = backend.permissionOptions(action, scope.repositoryActions ? "active" : undefined).filter(option => {
    if (option === "always") return Boolean(save)
    if (option === ALLOW_REPOSITORY_INSPECTION) return Boolean(repositoryInspectionRequest(permission))
    return true
  })
  return { action, options, ...(save ? { save } : {}) }
}

export function projectQuestions(input: {
  forms?: Form[]
  permissions?: PendingInteractionSummary[]
  browser?: BrowserPermissionScope
  turnID?: string
}): PendingQuestion[] {
  const forms = (input.forms ?? []).map(({ id, title, fields }) => {
    if (!input.browser?.canPersist && fields.some(isSecretField)) {
      return { id, title: title + " This credential request requires a workspace owner or admin.", fields: [] }
    }
    return { id, title, fields: fields.map(field => isSecretField(field) ? { ...field, default: undefined } : field) }
  })
  const permissions = input.permissions ?? []
  const projected = backend.projectQuestions<PendingQuestion[]>({
    forms, turnID: input.turnID,
    permissions: permissions.map(({ id, action, resources }) => ({ id, action, resources })),
  })
  const browser = input.browser
  if (!browser) return projected
  // Projection keeps the first occurrence of each ID across both lists.
  return projected.map(question => {
    if (question.kind !== "permission") return question
    const permission = permissions.find(item => item.id === question.id)
    if (!permission) throw new Error("Missing permission for projected question")
    return { ...question, ...browserPermission(permission, browser) }
  })
}
