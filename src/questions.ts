import { isSecretField, visibleFields, type Form, type FormField } from "./slack-forms"
import { ALLOW_REPOSITORY_INSPECTION, REPOSITORY_INSPECTION, USE_REPOSITORY_TOOLS, repositoryInspectionRequest } from "./repository-inspection"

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
  const options = permissionOptions(action, scope.repositoryActions).filter(option => {
    if (option === "always") return Boolean(save)
    if (option === ALLOW_REPOSITORY_INSPECTION) return Boolean(repositoryInspectionRequest(permission))
    return true
  })
  return { action, options, ...(save ? { save } : {}) }
}

function permissionPrompt(permission: PendingInteractionSummary): string {
  const resources = permission.resources.filter(Boolean)
  return resources.length
    ? `${permission.action}: ${resources.join(", ")}`
    : permission.action
}

function permissionOptions(action: string, repositoryActions: boolean): string[] {
  if (repositoryActions && action === REPOSITORY_INSPECTION) return ["once", ALLOW_REPOSITORY_INSPECTION, "reject"]
  if (repositoryActions && action === "shell") return [...PERMISSION_OPTIONS, USE_REPOSITORY_TOOLS]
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
    default: isSecretField(field) ? undefined : field.default,
    options: options?.map(({ value, label, description }) => ({ value, label, description })),
    when: when?.map(({ key, op, value }) => ({ key, op, value })),
  }
}

export function projectQuestions(input: {
  forms?: Form[]
  permissions?: PendingInteractionSummary[]
  browser?: BrowserPermissionScope
  turnID?: string
}): PendingQuestion[] {
  const turn = input.turnID ? { turnID: input.turnID } : {}
  const forms = (input.forms ?? []).map((form) => {
    // Only a browser manager may see credential-request field metadata. API,
    // MCP and ordinary member callers see a redacted prompt and no field keys.
    const restricted = (!input.browser || !input.browser.canPersist) && form.fields.some(isSecretField)
    const fields = restricted ? [] : visibleFields(form).map(questionField)
    const prompt = restricted ? form.title + " This credential request requires a workspace owner or admin." : form.title
    return { id: form.id, kind: "question" as const, prompt, options: formOptions(fields), fields, ...turn }
  })
  const permissions = (input.permissions ?? []).map((permission) => ({
    id: permission.id,
    kind: "permission" as const,
    prompt: permissionPrompt(permission),
    ...(input.browser ? browserPermission(permission, input.browser) : { options: permissionOptions(permission.action, Boolean(input.turnID)) }),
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
