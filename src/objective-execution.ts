import { z } from "zod"

const revision = z.int().positive()
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const turn = z.string().regex(/^turn_[a-f0-9-]{36}$/)
const timestamp = z.int().nonnegative()

export const objectiveDispatch = z.strictObject({
  schemaVersion: z.literal(1), expectedRevision: revision, profile: z.literal("one-response-v1"),
})
export const objectiveReview = z.strictObject({
  schemaVersion: z.literal(1), expectedRevision: revision, turnID: turn, replySHA256: digest,
  verdict: z.enum(["accept", "refuse"]), rationale: z.string().trim().min(1).max(1200),
})

export const objectiveExecution = z.strictObject({
  schemaVersion: z.literal(1), profile: z.literal("one-response-v1"), objectiveRevision: revision,
  inputSHA256: digest, criteriaSHA256: digest, turnID: turn, authorizedAt: timestamp,
  role: z.literal("owner"), model: z.literal("openai/gpt-6-luna"), reservationUSD: z.literal(0.266),
  state: z.enum(["pending", "completed", "failed", "unknown"]), costUSD: z.number().nonnegative().nullable(),
  settlement: z.enum(["held", "settled", "unknown"]), replySHA256: digest.nullable(),
  finishedAt: timestamp.nullable(), current: z.boolean(),
  review: objectiveReview.extend({ reviewedAt: timestamp, role: z.literal("owner") }).nullable(),
})
export const objectiveResult = z.strictObject({
  schemaVersion: z.literal(1), objectiveRevision: revision, turnID: turn, replySHA256: digest, reply: z.string().min(1),
})
export const objectiveAvailability = z.enum(["ready", "owner_required", "disabled", "model_required", "key_required",
  "budget", "open_decisions", "already_started", "unavailable"])
export type ObjectiveExecution = z.infer<typeof objectiveExecution>
export type ObjectiveReview = z.infer<typeof objectiveReview>
export type ObjectiveDispatch = z.infer<typeof objectiveDispatch>
