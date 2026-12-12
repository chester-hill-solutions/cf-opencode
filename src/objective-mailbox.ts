import { z } from "zod"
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
    .max(OBJECTIVE_MAILBOX_LIMITS.deliveries).refine(entries => new Set(entries.map(row => row.deliveryID)).size === entries.length),
})

export type ObjectiveMailboxOperation = "accept" | "deliver" | "incorporate" | "receipt"
export type ObjectiveMailboxAuthorizer = (
  scope: ObjectiveMailboxScope, operation: ObjectiveMailboxOperation, txn: Pick<DurableObjectTransaction, "get">,
  intent: Readonly<{ deliveryID: string; digest?: string }>,
) => boolean | Promise<boolean>

function receipt(scope: ObjectiveMailboxScope, entry: Entry): ObjectiveDeliveryReceipt {
  return {
    ...entry, taskID: scope.taskID, turnID: scope.turnID, modelConsumption: "unknown",
    incorporation: entry.incorporatedAt !== undefined ? "confirmed" : entry.deliveredAt === undefined ? "pending" : "unknown",
  }
}

function readEntries(stored: unknown, scope: ObjectiveMailboxScope) {
  if (stored === undefined) return []
  const parsed = ledgerSchema.safeParse(stored)
  if (!parsed.success) throw new Error("objective_mailbox_invalid_record")
  if (JSON.stringify(parsed.data.scope) !== JSON.stringify(scope)) throw new Error("objective_mailbox_scope_mismatch")
  return parsed.data.entries
}

function matched(entry: Entry | undefined, digest: string): Entry {
  if (!entry || entry.digest !== digest) throw new Error("objective_mailbox_conflict")
  return entry
}

type Access = { txn: DurableObjectTransaction; entries: Entry[]; now: number; entry?: Entry; payloadKey: string }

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
      if (entry) return receipt(this.scope, matched(entry, digest))
      if (message.expiresAt <= now || message.expiresAt - now > OBJECTIVE_MAILBOX_LIMITS.lifetimeMs) {
        throw new Error("objective_mailbox_invalid_expiry")
      }
      if (entries.length >= OBJECTIVE_MAILBOX_LIMITS.deliveries) throw new Error("objective_mailbox_full")
      const accepted = { deliveryID: message.deliveryID, digest, acceptedAt: now, expiresAt: message.expiresAt }
      await txn.put(payloadKey, message.text)
      entries.push(accepted)
      await this.save(txn, entries)
      return receipt(this.scope, accepted)
    })
  }

  /** At most one handoff. Losing the response leaves incorporation unknown, never a retry of the text. */
  async deliver(deliveryID: string, digest: string): Promise<{ receipt: ObjectiveDeliveryReceipt; text?: string }> {
    const result = await this.access("deliver", deliveryID, digest, async ({ txn, entries, now, entry, payloadKey }) => {
      const current = matched(entry, digest)
      if (current.deliveredAt !== undefined) return { receipt: receipt(this.scope, current) }
      if (now >= current.expiresAt) return
      const text = await txn.get<string>(payloadKey)
      if (typeof text !== "string" || await digestFor(this.scope, { ...current, text }) !== current.digest) {
        throw new Error("objective_mailbox_invalid_record")
      }
      current.deliveredAt = now
      await txn.delete(payloadKey)
      await this.save(txn, entries)
      return { receipt: receipt(this.scope, current), text }
    })
    if (!result) throw new Error("objective_mailbox_expired")
    return result
  }

  /** Reserved for the host after observing incorporation into this exact turn. */
  async incorporate(deliveryID: string, digest: string): Promise<ObjectiveDeliveryReceipt> {
    return this.access("incorporate", deliveryID, digest, async ({ txn, entries, now, entry }) => {
      const current = matched(entry, digest)
      if (current.deliveredAt === undefined) throw new Error("objective_mailbox_undelivered")
      if (current.incorporatedAt !== undefined) return receipt(this.scope, current)
      if (now >= current.expiresAt) throw new Error("objective_mailbox_expired")
      current.incorporatedAt = now
      await this.save(txn, entries)
      return receipt(this.scope, current)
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
      const entries = readEntries(await txn.get(this.key), this.scope)
      const now = time.parse(this.clock())
      const entry = entries.find(row => row.deliveryID === deliveryID)
      if (entry && now < (entry.incorporatedAt ?? entry.deliveredAt ?? entry.acceptedAt)) throw new Error("objective_mailbox_clock")
      const payloadKey = `objective-text:v1:${this.key}:${deliveryID}`
      // Expire payloads lazily. Keep the IDs, digest and any uncertain outcomes.
      if (entry && entry.deliveredAt === undefined && now >= entry.expiresAt) await txn.delete(payloadKey)
      return apply({ txn, entries, now, entry, payloadKey })
    })
  }

  private save(txn: DurableObjectTransaction, entries: Entry[]) {
    return txn.put(this.key, { version: 1, scope: this.scope, entries })
  }
}
