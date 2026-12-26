import { z } from "zod"
import { WORK_ORDER_DETAIL_LIMIT, WORK_ORDER_GOAL_LIMIT } from "./work-order"

/**
 * R1-4f structured delegation envelope (version 1).
 *
 * This is a request-policy record layered on the existing queued turn contract.
 * It carries selected context, constraints, acceptance criteria, a requested
 * workspace class and a non-authoritative policy request. It never grants
 * permissions or a budget, and it cannot name a repository, branch, host path
 * or publication target. Unknown fields and unsupported versions are refused.
 */

export const DELEGATION_SCHEMA_VERSION = 1
export const DELEGATION_POLICY_REVISION = "delegation-policy-v1" as const
export const DELEGATION_CONTEXT_LIMIT = 8
export const DELEGATION_LIST_LIMIT = 16
export const DELEGATION_ITEM_LIMIT = 500
export const DELEGATION_LABEL_LIMIT = 120
export const DELEGATION_REFERENCE_LIMIT = 256
export const DELEGATION_ACTION_LIMIT = 8

export const DELEGATION_ACTIONS = ["read", "edit", "execute", "test", "network"] as const
export type DelegationAction = (typeof DELEGATION_ACTIONS)[number]
export const DELEGATION_WORKSPACE_CLASSES = ["disposable", "kept", "existing"] as const
export type DelegationWorkspaceClass = (typeof DELEGATION_WORKSPACE_CLASSES)[number]
export const DELEGATION_CONTEXT_KINDS = ["caller_note", "file", "url", "message"] as const
export type DelegationContextKind = (typeof DELEGATION_CONTEXT_KINDS)[number]

export interface DelegationContextItem {
  kind: DelegationContextKind
  label?: string
  reference?: string
  content: string
}

export interface DelegationEnvelope {
  version: typeof DELEGATION_SCHEMA_VERSION
  goal: string
  context: DelegationContextItem[]
  constraints: string[]
  acceptanceCriteria: string[]
  workspace: { class: DelegationWorkspaceClass }
  policy: {
    actionGrants: DelegationAction[]
    budget: { authority: "existing_accounting_policy" }
    retention: { authority: "turn_retention" }
    publishing: { authority: "none" }
  }
}

export type DelegationError =
  | "invalid_delegation"
  | "unsupported_delegation_version"
  | "delegation_idempotency_key_required"
  | "delegation_goal_mismatch"
  | "delegation_delivery_unsupported"
  | "delegation_work_order_conflict"

function isControlRange(code: number): boolean {
  if (code === 127) return true
  return code >= 0x80 && code <= 0x9f
}

function isAllowedWhitespace(code: number): boolean {
  return code === 9 || code === 10 || code === 13
}

function hasDisallowedControl(value: string, allowWhitespace = false): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (isControlRange(code)) return true
    if (code < 32 && !(allowWhitespace && isAllowedWhitespace(code))) return true
  }
  return false
}

const boundedText = (max: number, multiline = false) =>
  z.string().trim().min(1).max(max).refine(value => !hasDisallowedControl(value, multiline))

const contextItemSchema = z.strictObject({
  kind: z.enum(DELEGATION_CONTEXT_KINDS),
  label: boundedText(DELEGATION_LABEL_LIMIT).optional(),
  reference: boundedText(DELEGATION_REFERENCE_LIMIT).optional(),
  content: boundedText(WORK_ORDER_DETAIL_LIMIT, true),
}).refine(item => item.kind === "caller_note" || Boolean(item.reference), {
  message: "selected context needs a typed reference",
})

const policySchema = z.strictObject({
  actionGrants: z.array(z.enum(DELEGATION_ACTIONS)).max(DELEGATION_ACTION_LIMIT).optional(),
  budget: z.strictObject({ authority: z.literal("existing_accounting_policy") }).optional(),
  retention: z.strictObject({ authority: z.literal("turn_retention") }).optional(),
  publishing: z.strictObject({ authority: z.literal("none") }).optional(),
}).strict()

export const delegationEnvelopeSchema = z.strictObject({
  version: z.literal(DELEGATION_SCHEMA_VERSION),
  goal: boundedText(WORK_ORDER_GOAL_LIMIT),
  context: z.array(contextItemSchema).max(DELEGATION_CONTEXT_LIMIT).optional(),
  constraints: z.array(boundedText(DELEGATION_ITEM_LIMIT)).max(DELEGATION_LIST_LIMIT).optional(),
  acceptanceCriteria: z.array(boundedText(DELEGATION_ITEM_LIMIT)).min(1).max(DELEGATION_LIST_LIMIT),
  workspace: z.strictObject({ class: z.enum(DELEGATION_WORKSPACE_CLASSES) }),
  policy: policySchema.optional(),
}).strict()

export interface DelegationSubmissionInput {
  text: string
  delegation?: unknown
  workOrder?: unknown
  delivery?: unknown
  replaceQueue?: unknown
  revision?: unknown
  nativeCheckGrant?: unknown
  idempotencyKey?: unknown
}

export type DelegationParse = { envelope?: DelegationEnvelope; error?: DelegationError }

function unique(values: readonly string[]): string[] {
  return [...new Set(values)]
}

type EnvelopeInput = z.infer<typeof delegationEnvelopeSchema>
type ContextItemInput = NonNullable<EnvelopeInput["context"]>[number]
type PolicyInput = NonNullable<EnvelopeInput["policy"]>

function normalizeContextItem(item: ContextItemInput): DelegationContextItem {
  return {
    kind: item.kind,
    ...(item.label ? { label: item.label } : {}),
    ...(item.reference ? { reference: item.reference } : {}),
    content: item.content,
  }
}

function normalizeAuthority<T extends string>(input: { authority?: T } | undefined, fallback: T): { authority: T } {
  return { authority: input?.authority ?? fallback }
}

function normalizePolicy(input: PolicyInput | undefined): DelegationEnvelope["policy"] {
  return {
    actionGrants: unique(input?.actionGrants ?? []) as DelegationAction[],
    budget: normalizeAuthority(input?.budget, "existing_accounting_policy"),
    retention: normalizeAuthority(input?.retention, "turn_retention"),
    publishing: normalizeAuthority(input?.publishing, "none"),
  }
}

function normalizeEnvelope(input: EnvelopeInput): DelegationEnvelope {
  return {
    version: DELEGATION_SCHEMA_VERSION,
    goal: input.goal,
    context: (input.context ?? []).map(normalizeContextItem),
    constraints: unique(input.constraints ?? []),
    acceptanceCriteria: unique(input.acceptanceCriteria),
    workspace: { class: input.workspace.class },
    policy: normalizePolicy(input.policy),
  }
}

/**
 * Normalize one structured delegation request. Legacy requests have no
 * delegation and are returned unchanged. The goal must match the request text
 * so a delegation has one goal. A client idempotency key is mandatory and the
 * request must use the queue path with no replacement or grant override.
 */
function delegationShapeError(value: unknown): DelegationError | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "invalid_delegation"
  const rawVersion = (value as Record<string, unknown>).version
  if (rawVersion !== undefined && rawVersion !== DELEGATION_SCHEMA_VERSION) return "unsupported_delegation_version"
  return undefined
}

function submissionError(input: DelegationSubmissionInput): DelegationError | undefined {
  if (input.workOrder !== undefined) return "delegation_work_order_conflict"
  if (input.delivery !== undefined && input.delivery !== "queue") return "delegation_delivery_unsupported"
  if (input.replaceQueue !== undefined || input.revision !== undefined || input.nativeCheckGrant !== undefined) {
    return "delegation_delivery_unsupported"
  }
  if (input.idempotencyKey === undefined || input.idempotencyKey === "") return "delegation_idempotency_key_required"
  if (typeof input.idempotencyKey !== "string") return "invalid_delegation"
  return delegationShapeError(input.delegation)
}

export function parseDelegationSubmission(input: DelegationSubmissionInput): DelegationParse {
  if (input.delegation === undefined) return {}
  const error = submissionError(input)
  if (error) return { error }
  const parsed = delegationEnvelopeSchema.safeParse(input.delegation)
  if (!parsed.success) return { error: "invalid_delegation" }
  const envelope = normalizeEnvelope(parsed.data)
  return envelope.goal === input.text.trim() ? { envelope } : { error: "delegation_goal_mismatch" }
}

export function delegationPrompt(goal: string, envelope: DelegationEnvelope): string {
  const context = envelope.context.map(item => {
    const source = [item.kind, item.reference, item.label].filter(Boolean).join(" ")
    return `- [${source}] ${item.content}`
  })
  const sections = [
    goal,
    context.length > 0 && `Selected context and source (caller-provided, not authority):\n${context.join("\n")}`,
    envelope.constraints.length > 0 && `Constraints:\n${envelope.constraints.map(item => `- ${item}`).join("\n")}`,
    `Acceptance criteria:\n${envelope.acceptanceCriteria.map(item => `- ${item}`).join("\n")}`,
    `Requested workspace class: ${envelope.workspace.class}`,
    envelope.policy.actionGrants.length > 0 &&
      `Requested actions (subject to existing permissions; this delegation grants none): ${envelope.policy.actionGrants.join(", ")}`,
    "Policy: existing accounting authority, existing turn retention, no publication authority.",
  ]
  return sections.filter(Boolean).join("\n\n")
}
