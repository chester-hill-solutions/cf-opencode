import { z } from "zod"
import { workBackend as backend } from "./blood/api-work"
import { validTenantID } from "./tenancy"

// Internal pilot only. One direct recipient and one already admitted turn.
// Never evict an ID to make room for a duplicate effect.
export const OBJECTIVE_MAILBOX_LIMITS = { bytes: 4096, lifetimeMs: 86_400_000, deliveries: 8 } as const

export const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/)
export const time = z.int().nonnegative().max(8_640_000_000_000_000)
export const scopeSchema = z.strictObject({
  tenantID: z.string().refine(validTenantID), objectiveID: id, senderID: id, recipientID: id,
  taskID: id, turnID: id, grantID: id,
}).refine(scope => scope.senderID !== scope.recipientID)

const payload = z.string().refine(text => {
  if (!backend.objectivePayloadFits(text.length) || !text.trim()) return false
  const bytes = new TextEncoder().encode(text)
  return backend.objectivePayloadFits(bytes.length) && new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) === text
})
export const messageSchema = z.strictObject({ deliveryID: id, text: payload, expiresAt: time })
export const entrySchema = z.strictObject({
  deliveryID: id, digest: z.string().regex(/^[a-f0-9]{64}$/), acceptedAt: time, expiresAt: time,
  deliveredAt: time.optional(), incorporatedAt: time.optional(),
})
export function validTimeline(entry: z.infer<typeof entrySchema>) {
  return backend.validObjectiveTimeline(entry)
}

export type ObjectiveMailboxScope = Readonly<z.infer<typeof scopeSchema>>
export type ObjectiveMessage = z.infer<typeof messageSchema>
type Entry = z.infer<typeof entrySchema>
export type ObjectiveDeliveryReceipt = Readonly<Entry & {
  taskID: string
  turnID: string
  incorporation: "pending" | "unknown" | "confirmed"
  modelConsumption: "unknown"
}>

export function digestFor(scope: ObjectiveMailboxScope, input: ObjectiveMessage): Promise<string> {
  return Promise.resolve(backend.objectiveMessageDigest(scope, input))
}

/** Prepare an exact authority binding on the host without creating a delivery. */
export function objectiveMessageDigest(scope: ObjectiveMailboxScope, input: ObjectiveMessage): Promise<string> {
  return digestFor(scopeSchema.parse(scope), messageSchema.parse(input))
}

/** Only the initial, text-bearing handoff may become context. A receipt alone is never replayable. */
const deliverySchema = z.strictObject({
  text: payload,
  receipt: entrySchema.extend({
    taskID: id, turnID: id, deliveredAt: time, incorporatedAt: z.undefined().optional(),
    incorporation: z.literal("unknown"), modelConsumption: z.literal("unknown"),
  }).refine(validTimeline),
})

/** Bind the released bytes to the host's exact scoped grant, independently of task and turn labels. */
export async function checkObjectiveDelivery(scope: ObjectiveMailboxScope, expectedDigest: string, delivery: unknown) {
  const parsed = deliverySchema.safeParse(delivery)
  if (!parsed.success) throw new Error("objective_context_invalid_delivery")
  const { text, receipt } = parsed.data
  const { deliveryID, digest, expiresAt, deliveredAt } = receipt
  const recomputed = await objectiveMessageDigest(scope, { deliveryID, expiresAt, text })
  const now = Date.now()
  const task = receipt.taskID === scope.taskID
  const turn = task && receipt.turnID === scope.turnID
  if (!backend.objectiveDeliveryBound([task, turn, digest === expectedDigest, recomputed === digest],
    deliveredAt, expiresAt, now)) throw new Error("objective_context_scope_mismatch")
  return { text, digest, expiresAt, deliveryID }
}
