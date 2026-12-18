import { z } from "zod"
import { internetPolicy } from "./internet-policy"
import { objectiveDispatch, objectiveReview, type ObjectiveReview } from "./objective-execution"
import type { ObjectiveRecord } from "./objective-record"
import { modelReservationUSD, type ModelHold } from "./provider-channel/model"
import { channelHoldPricing } from "./provider-channel/pricing"
import { channelModel } from "./provider-channel/types"
import { reserveUsageHold, type SettingsReservationTransaction, type StoredReservationHold } from "./settings-reservations"
import { validHoldPricing } from "./spend-catalog"
import type { HarnessSettings } from "./settings"

export const objectiveModel = "openai/" + channelModel
export const objectiveHeaders = { "cache-control": "private, no-store" }
export const issue = (status: number, message: string) => Response.json({ error: message }, { status, headers: objectiveHeaders })
const stale = () => issue(409, "The goal or its authority changed. Reload it before continuing.")
const hash = z.string().regex(/^[0-9a-f]{64}$/)
const pin = z.strictObject({
  turnID: z.string().regex(/^turn_[a-f0-9-]{36}$/), ownerHash: hash,
  inputSHA256: hash, criteriaSHA256: hash, objectiveRevision: z.int().positive(),
  settingsVersion: z.int().positive(), providerRevision: z.int().positive(),
})
const claim = z.strictObject({ dispatch: objectiveDispatch, pin })
export const objectiveBinding = pin.extend({
  authorizedAt: z.int().nonnegative(), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  review: objectiveReview.extend({ reviewedAt: z.int().nonnegative(), role: z.literal("owner") }).nullable(),
})
export const admission = z.union([z.strictObject({ confirmTurn: pin.shape.turnID }), claim, z.strictObject({ review: objectiveReview, ownerHash: hash })])
export type ObjectiveBinding = z.infer<typeof objectiveBinding>
type Action = z.infer<typeof admission>
export type StoredObjective = { record: ObjectiveRecord; link: ObjectiveBinding | null; created?: boolean; repositoryStarted?: boolean }

export function objectiveHold(turnID: string, date: string): ModelHold {
  return { reservationID: turnID, conversationID: "provider-" + turnID, date }
}

export function dispatchBlock(record: ObjectiveRecord, settings: HarnessSettings) {
  if (record.current.unresolvedDecisions.length) return "open_decisions"
  if (record.current.spendCeilingUSD < modelReservationUSD) return "budget"
  if (settings.model !== objectiveModel) return "model_required"
  if (internetPolicy(settings).length) return "unavailable"
  if (!settings.onboarding.providerRevision) return "key_required"
  return undefined
}

const output = (value: StoredObjective, status = 200) => Response.json(value, { status })

export function budgetPort(txn: DurableObjectTransaction): SettingsReservationTransaction {
  return {
    get: key => txn.get(key), put: (key, value) => txn.put(key, value),
    list: options => txn.list(options), delete: async key => { await txn.delete(key) },
  }
}

type Scope = {
  txn: DurableObjectTransaction; key: string; record: ObjectiveRecord; settings: HarnessSettings; link: ObjectiveBinding | null; repositoryStarted?: boolean
}

async function save(txn: DurableObjectTransaction, key: string, link: ObjectiveBinding) {
  const head = await txn.get<object>(key)
  if (!head) throw new Error("Missing objective")
  await txn.put(key, { ...head, link })
}

async function start({ txn, key, record, settings }: Scope, start: z.infer<typeof claim>) {
  const { pin } = start
  if (pin.objectiveRevision !== record.current.revision || pin.settingsVersion !== settings.version ||
    pin.providerRevision !== settings.onboarding.providerRevision || dispatchBlock(record, settings)) return stale()
  const { reservationID, conversationID } = objectiveHold(pin.turnID, "")
  const held = await reserveUsageHold(budgetPort(txn), {
    reservationID, conversationID, costUSD: modelReservationUSD, budgetUSD: settings.dailyBudgetUSD,
    pricing: channelHoldPricing("objective"),
  })
  if (held.kind === "denied") return issue(429, "The daily budget cannot cover this response.")
  if (held.kind !== "granted") return issue(503, "The usage reservation could not be verified.")
  const link: ObjectiveBinding = { ...pin, date: held.date, authorizedAt: Date.now(), review: null }
  await save(txn, key, link)
  return output({ record, link, created: true })
}

async function review(txn: DurableObjectTransaction, key: string, value: StoredObjective, review: ObjectiveReview) {
  const { link, record } = value
  if (!link || link.turnID !== review.turnID || link.objectiveRevision !== record.current.revision) return stale()
  if (link.review) {
    const { reviewedAt: _time, role: _role, ...saved } = link.review
    return JSON.stringify(saved) === JSON.stringify(review) ? output(value) : stale()
  }
  const updated = { ...link, review: { ...review, reviewedAt: Date.now(), role: "owner" as const } }
  await save(txn, key, updated)
  return output({ record, link: updated })
}

/** One attempt for the entire objective. A plan revision cannot erase an earlier
 * commitment. The revision fence, admission and Settings hold commit together. */
export async function objectiveAdmission(scope: Scope, action?: Action, status = 200) {
  const { txn, key, record, link } = scope
  if (scope.repositoryStarted) return action ? stale() : output({ record, link, repositoryStarted: true }, status)
  if (!action) return output({ record, link }, status)
  if ("confirmTurn" in action) return confirm(scope, action.confirmTurn)
  if ("review" in action) {
    if (action.review.expectedRevision !== record.current.revision || link?.ownerHash !== action.ownerHash) return stale()
    return review(txn, key, { record, link }, action.review)
  }
  return claimOnce(scope, action, link)
}

function claimOnce(scope: Scope, action: z.infer<typeof claim>, link: ObjectiveBinding | null) {
  const { record } = scope
  if (action.dispatch.expectedRevision !== record.current.revision) return stale()
  if (!link) return start(scope, action)
  if (link.ownerHash !== action.pin.ownerHash || link.objectiveRevision !== record.current.revision) return stale()
  return output({ record, link })
}

async function confirm({ record, settings, txn, link }: Scope, id: string) {
  if (!link || link.turnID !== id || record.current.revision !== link.objectiveRevision ||
    settings.version !== link.settingsVersion || settings.onboarding.providerRevision !== link.providerRevision ||
    Date.now() - link.authorizedAt >= 60_000 || dispatchBlock(record, settings)) return stale()
  const hold = objectiveHold(id, link.date)
  const held = await txn.get<StoredReservationHold>("reservation:" + hold.conversationID)
  return matchesHold(held, hold) ? new Response(null, { status: 204 }) : stale()
}

export function objectivePricingMatches(pricing: StoredReservationHold["pricing"]): boolean {
  if (pricing === undefined) return true
  if (!validHoldPricing(pricing)) return false
  const expected = channelHoldPricing("objective")
  return pricing.kind === expected.kind && pricing.guarantee === expected.guarantee &&
    pricing.model === expected.model && pricing.priceVersion === expected.priceVersion &&
    pricing.worstCaseUSD === expected.worstCaseUSD && pricing.basis === expected.basis
}

function matchesHold(held: StoredReservationHold | undefined, expected: ModelHold) {
  return held?.reservationID === expected.reservationID && held.conversationID === expected.conversationID &&
    held.date === expected.date && held.costUSD === modelReservationUSD && objectivePricingMatches(held.pricing)
}
