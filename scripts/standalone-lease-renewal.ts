import { z } from "zod"
import { isConversationLeaseRecord } from "../src/conversation/lease-state"
import { parseConversationKey } from "../src/tenancy"
import { LEASE_TTL_MS, renewPinnedQuotaLease, type QuotaDatabase, type QuotaRefusal } from "../src/tenancy-quota"
import type { StandaloneConversationStorage } from "./standalone-conversation-storage"
import { settingsActivationCurrent, type StandaloneSettingsActivation } from "./standalone-settings-authority"
import { boundWorkspaceTransaction } from "./standalone-workspace-ownership"

const timestamp = z.int().nonnegative()
const owner = z.string().min(1).max(256)
const request = z.strictObject({
  requestID: z.uuid().lowercase(),
  turn: z.strictObject({ sessionID: owner, turnID: owner, operationID: owner }),
  acquiredAt: timestamp, renewedAt: timestamp, expiresAt: timestamp,
})
type Request = z.infer<typeof request>
type Outcome =
  | { kind: "renewed"; renewedAt: number; expiresAt: number }
  | { kind: "refused"; refusal: QuotaRefusal }
  | { kind: "unknown" | "not_found" | "unavailable" }

type Receipt = { request: Request; outcome: Outcome }
const pendingKey = "standalone:lease-renew:v1:pending"

export interface StandaloneLeaseBinding {
  activation: StandaloneSettingsActivation
  /** Trusted existing Settings quota authority. Never populated from a wake. */
  quota: QuotaDatabase
  request: Request
}

function held(value: unknown, pin: Request, now: number) {
  return isConversationLeaseRecord(value) && value.desired === "held" && value.status === "acknowledged" &&
    !value.errorCode && value.requestStartedAt <= pin.renewedAt && value.acknowledgedUntil === pin.expiresAt && pin.expiresAt > now &&
    pin.acquiredAt <= pin.renewedAt && pin.renewedAt < now && pin.expiresAt < now + LEASE_TTL_MS
}

/** One host-selected renewal. No lease acquisition, workspace binding or job scheduling. */
export function standaloneLeaseRenewal(handle: StandaloneConversationStorage, binding?: StandaloneLeaseBinding) {
  const conversationID = handle.scopeID
  const agent = parseConversationKey(conversationID)
  if (!agent || !binding?.quota?.prepare || !binding.activation) throw new Error("Standalone capability is unsupported: lease:renew")
  const { activation, quota } = binding
  const pin = request.parse(binding.request)
  const identity = { ...agent, leaseID: conversationID }
  const current = settingsActivationCurrent(activation, conversationID)
  const receiptKey = "standalone:lease-renew:v1:receipt:" + pin.requestID
  const run = boundWorkspaceTransaction(handle)
  const generation = String(handle.fence.generation)

  async function renew(): Promise<Outcome> {
    if (!current()) throw new Error("Retired Settings activation")
    // Commit uncertainty before crossing into Settings. Never resend an unknown effect.
    const prior = await run(pin.turn, generation, current, async tx => {
      const saved = await tx.get<Receipt>(receiptKey)
      if (saved) {
        if (JSON.stringify(request.parse(saved.request)) !== JSON.stringify(pin)) throw new Error("Lease request identity conflict")
        return saved.outcome
      }
      if (await tx.get(pendingKey) !== undefined) return { kind: "unknown" } as const
      if (!held(await tx.get("containerLease"), pin, Date.now())) return { kind: "not_found" } as const
      await tx.put(pendingKey, pin.requestID)
      await tx.put(receiptKey, { request: pin, outcome: { kind: "unknown" } })
      return undefined
    })
    if (prior) return prior

    return run(pin.turn, generation, current, async tx => {
      if (await tx.get(pendingKey) !== pin.requestID) throw new Error("Lease renewal intent changed")
      const lease = await tx.get("containerLease")
      const now = Date.now()
      if (!current()) throw new Error("Settings activation retired")
      const outcome = held(lease, pin, now)
        ? await renewPinnedQuotaLease(quota, identity, pin, now)
        : { kind: "not_found" } as const
      if (outcome.kind === "unknown") return outcome
      if (outcome.kind === "renewed") {
        await tx.put("containerLease", {
          version: 1, desired: "held", status: "acknowledged",
          requestStartedAt: outcome.renewedAt, acknowledgedUntil: outcome.expiresAt,
        })
      }
      await tx.put(receiptKey, { request: pin, outcome })
      await tx.delete(pendingKey)
      return outcome
    })
  }
  return { renew }
}
