import { z } from "zod"
import { workBackend as backend } from "./blood/api-work"
import {
  digestFor, entrySchema, id, messageSchema, OBJECTIVE_MAILBOX_LIMITS, scopeSchema, time, validTimeline,
  type ObjectiveDeliveryReceipt, type ObjectiveMailboxScope, type ObjectiveMessage,
} from "./objective-context-message"

export {
  OBJECTIVE_MAILBOX_LIMITS, objectiveMessageDigest,
  type ObjectiveDeliveryReceipt, type ObjectiveMailboxScope, type ObjectiveMessage,
} from "./objective-context-message"

type Entry = z.infer<typeof entrySchema>
const ledgerSchema = z.strictObject({
  version: z.literal(1), scope: scopeSchema, entries: z.array(entrySchema.refine(validTimeline)).min(1)
    .max(OBJECTIVE_MAILBOX_LIMITS.deliveries),
})

export type ObjectiveMailboxOperation = "accept" | "deliver" | "incorporate" | "receipt"
export type ObjectiveMailboxAuthorizer = (
  scope: ObjectiveMailboxScope, operation: ObjectiveMailboxOperation, txn: Pick<DurableObjectTransaction, "get">,
  intent: Readonly<{ deliveryID: string; digest?: string }>,
) => boolean | Promise<boolean>

function receipt(scope: ObjectiveMailboxScope, entry: Entry): ObjectiveDeliveryReceipt {
  return backend.objectiveMailboxReceipt<ObjectiveDeliveryReceipt>(scope, entry)
}

function readEntries(stored: unknown, scope: ObjectiveMailboxScope, deliveryID: string) {
  if (stored === undefined) return { entries: [] as Entry[], index: -1 }
  const parsed = ledgerSchema.safeParse(stored)
  if (!parsed.success) throw new Error("objective_mailbox_invalid_record")
  const { entries } = parsed.data
  const plan = backend.objectiveMailboxInbox(JSON.stringify(parsed.data.scope), JSON.stringify(scope),
    entries.map(row => row.deliveryID), deliveryID)
  if (plan.kind === "invalid_record") throw new Error("objective_mailbox_invalid_record")
  if (plan.kind === "scope_mismatch") throw new Error("objective_mailbox_scope_mismatch")
  return { entries, index: plan.index }
}

type Access = { txn: DurableObjectTransaction; entries: Entry[]; now: number; entry?: Entry; payloadKey: string }
type AcceptPlan =
  | { kind: "existing"; receipt: ObjectiveDeliveryReceipt }
  | { kind: "accepted"; entry: Entry; receipt: ObjectiveDeliveryReceipt }
  | { kind: "conflict" } | { kind: "invalid_expiry" } | { kind: "full" }
type DeliverPrecheck =
  | { kind: "already"; receipt: ObjectiveDeliveryReceipt }
  | { kind: "conflict" } | { kind: "expired" } | { kind: "ready" }
type DeliverApply =
  | { kind: "delivered"; deliveredAt: number; receipt: ObjectiveDeliveryReceipt }
  | { kind: "conflict" } | { kind: "invalid_record" }
type IncorporatePlan =
  | { kind: "existing"; receipt: ObjectiveDeliveryReceipt }
  | { kind: "incorporated"; incorporatedAt: number; receipt: ObjectiveDeliveryReceipt }
  | { kind: "conflict" } | { kind: "undelivered" } | { kind: "expired" }

/**
 * Recipient-side receipt ledger, with no wake, scheduling or model hooks. The
 * host supplies a server-resolved scope and rechecks it on each operation.
 * Authorization must be repeatable and side-effect free across transaction retries.
 * Text is untrusted input. It can never select a recipient, grant or action.
 */
export class ObjectiveMailbox {
  private readonly scope: ObjectiveMailboxScope
  private readonly key: string

  constructor(
    private readonly storage: Pick<DurableObjectStorage, "transaction">,
    scope: ObjectiveMailboxScope,
    private readonly authorize: ObjectiveMailboxAuthorizer,
    private readonly clock = Date.now,
  ) {
    const parsed = scopeSchema.safeParse(scope)
    if (!parsed.success) throw new Error("objective_mailbox_invalid_scope")
    this.scope = Object.freeze(parsed.data)
    this.key = `objective-mailbox:v1:${JSON.stringify([this.scope.tenantID, this.scope.objectiveID])}`
  }

  async accept(input: ObjectiveMessage): Promise<ObjectiveDeliveryReceipt> {
    const parsed = messageSchema.safeParse(input)
    if (!parsed.success) throw new Error("objective_mailbox_invalid_message")
    const message = parsed.data
    const digest = await digestFor(this.scope, message)
    return this.access("accept", message.deliveryID, digest, async ({ txn, entries, now, entry, payloadKey }) => {
      const plan = backend.objectiveMailboxAccept<AcceptPlan>({
        scope: this.scope,
        entries: entries.length,
        entry: entry ?? null,
        message: { deliveryID: message.deliveryID, digest, expiresAt: message.expiresAt },
        now,
      })
      if (plan.kind === "existing") return plan.receipt
      if (plan.kind === "conflict") throw new Error("objective_mailbox_conflict")
      if (plan.kind === "invalid_expiry") throw new Error("objective_mailbox_invalid_expiry")
      if (plan.kind === "full") throw new Error("objective_mailbox_full")
      await txn.put(payloadKey, message.text)
      entries.push(plan.entry)
      await this.save(txn, entries)
      return plan.receipt
    })
  }

  /** At most one handoff. Losing the response leaves incorporation unknown, never a retry of the text. */
  async deliver(deliveryID: string, digest: string): Promise<{ receipt: ObjectiveDeliveryReceipt; text?: string }> {
    const result = await this.access("deliver", deliveryID, digest, async ({ txn, entries, now, entry, payloadKey }) => {
      const precheck = backend.objectiveMailboxDeliverPrecheck<DeliverPrecheck>({
        scope: this.scope,
        entry: entry ?? null,
        digest,
        now,
      })
      if (precheck.kind === "conflict") throw new Error("objective_mailbox_conflict")
      if (precheck.kind === "already") return { receipt: precheck.receipt }
      if (precheck.kind === "expired") return
      const current = entry
      if (!current) throw new Error("objective_mailbox_conflict")
      const text = await txn.get<string>(payloadKey)
      if (typeof text !== "string") throw new Error("objective_mailbox_invalid_record")
      const recomputed = await digestFor(this.scope, { deliveryID: current.deliveryID, expiresAt: current.expiresAt, text })
      const applied = backend.objectiveMailboxDeliverApply<DeliverApply>({
        scope: this.scope,
        entry: current,
        digest,
        messageDigest: recomputed,
        now,
      })
      if (applied.kind === "conflict") throw new Error("objective_mailbox_conflict")
      if (applied.kind === "invalid_record") throw new Error("objective_mailbox_invalid_record")
      current.deliveredAt = applied.deliveredAt
      await txn.delete(payloadKey)
      await this.save(txn, entries)
      return { receipt: applied.receipt, text }
    })
    if (!result) throw new Error("objective_mailbox_expired")
    return result
  }

  /** Reserved for the host after observing incorporation into this exact turn. */
  async incorporate(deliveryID: string, digest: string): Promise<ObjectiveDeliveryReceipt> {
    return this.access("incorporate", deliveryID, digest, async ({ txn, entries, now, entry }) => {
      const plan = backend.objectiveMailboxIncorporate<IncorporatePlan>({
        scope: this.scope,
        entry: entry ?? null,
        digest,
        now,
      })
      if (plan.kind === "conflict") throw new Error("objective_mailbox_conflict")
      if (plan.kind === "undelivered") throw new Error("objective_mailbox_undelivered")
      if (plan.kind === "existing") return plan.receipt
      if (plan.kind === "expired") throw new Error("objective_mailbox_expired")
      const current = entry
      if (!current) throw new Error("objective_mailbox_conflict")
      current.incorporatedAt = plan.incorporatedAt
      await this.save(txn, entries)
      return plan.receipt
    })
  }

  async receipt(deliveryID: string): Promise<ObjectiveDeliveryReceipt | undefined> {
    return this.access("receipt", deliveryID, undefined, ({ entry }) => entry && receipt(this.scope, entry))
  }

  private access<T>(operation: ObjectiveMailboxOperation, deliveryID: string, digest: string | undefined,
    apply: (access: Access) => Promise<T> | T) {
    return this.storage.transaction(async txn => {
      const intent = { deliveryID, digest }
      if (!id.safeParse(deliveryID).success || await this.authorize(this.scope, operation, txn, intent) !== true) {
        throw new Error("objective_mailbox_denied")
      }
      const { entries, index } = readEntries(await txn.get(this.key), this.scope, deliveryID)
      const now = time.parse(this.clock())
      const entry = index < 0 ? undefined : entries[index]
      const payloadKey = `objective-text:v1:${this.key}:${deliveryID}`
      const access = backend.objectiveMailboxAccess(entry ?? null, now)
      if (access.kind === "clock") throw new Error("objective_mailbox_clock")
      // Expire payloads lazily. Keep the IDs, digest and any uncertain outcomes.
      if (access.kind === "expire") await txn.delete(payloadKey)
      return apply({ txn, entries, now, entry, payloadKey })
    })
  }

  private save(txn: DurableObjectTransaction, entries: Entry[]) {
    return txn.put(this.key, { version: 1, scope: this.scope, entries })
  }
}
