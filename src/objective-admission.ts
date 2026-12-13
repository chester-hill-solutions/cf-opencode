import { z } from "zod"
import { internetPolicy } from "./internet-policy"
import { objectiveDispatch, objectiveReview, type ObjectiveReview } from "./objective-execution"
import type { ObjectiveRecord } from "./objective-record"
import { modelReservationUSD, type ModelHold } from "./provider-channel/model"
import { channelModel } from "./provider-channel/types"
import { reserveUsageHold, type SettingsReservationTransaction } from "./settings-reservations"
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
const binding = pin.extend({
  authorizedAt: z.int().nonnegative(), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  review: objectiveReview.extend({ reviewedAt: z.int().nonnegative(), role: z.literal("owner") }).nullable(),
})
export const admission = z.union([claim, z.strictObject({ review: objectiveReview, ownerHash: hash })])
export type ObjectiveBinding = z.infer<typeof binding>
type Action = z.infer<typeof admission>
export type StoredObjective = { record: ObjectiveRecord; link: ObjectiveBinding | null; created?: boolean }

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

function budgetPort(txn: DurableObjectTransaction): SettingsReservationTransaction {
  return {
    get: key => txn.get(key), put: (key, value) => txn.put(key, value),
    list: options => txn.list(options), delete: async key => { await txn.delete(key) },
  }
}

async function start(txn: DurableObjectTransaction, key: string, record: ObjectiveRecord, settings: HarnessSettings, start: z.infer<typeof claim>) {
  const { pin } = start
  if (pin.objectiveRevision !== record.current.revision || pin.settingsVersion !== settings.version ||
    pin.providerRevision !== settings.onboarding.providerRevision || dispatchBlock(record, settings)) return stale()
  const { reservationID, conversationID } = objectiveHold(pin.turnID, "")
  const held = await reserveUsageHold(budgetPort(txn), {
    reservationID, conversationID, costUSD: modelReservationUSD, budgetUSD: settings.dailyBudgetUSD,
  })
  if (held.kind === "denied") return issue(429, "The daily budget cannot cover this response.")
  if (held.kind !== "granted") return issue(503, "The usage reservation could not be verified.")
  const link: ObjectiveBinding = { ...pin, date: held.date, authorizedAt: Date.now(), review: null }
  await txn.put(key, link)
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
  await txn.put(key, updated)
  return output({ record, link: updated })
}

/** One attempt for the entire objective. A plan revision cannot erase an earlier
 * commitment. The revision fence, admission and Settings hold commit together. */
export async function objectiveAdmission(txn: DurableObjectTransaction, key: string, record: ObjectiveRecord,
  settings: HarnessSettings, action?: Action, status = 200) {
  const raw = await txn.get(key)
  const link = raw === undefined ? null : binding.parse(raw)
  if (!action) return output({ record, link }, status)
  if ("review" in action) {
    if (action.review.expectedRevision !== record.current.revision || link?.ownerHash !== action.ownerHash) return stale()
    return review(txn, key, { record, link }, action.review)
  }
  if (action.dispatch.expectedRevision !== record.current.revision) return stale()
  if (!link) return start(txn, key, record, settings, action)
  if (link.ownerHash !== action.pin.ownerHash || link.objectiveRevision !== record.current.revision) return stale()
  return output({ record, link })
}
