import { z } from "zod"
import { KEY_PATTERN } from "./conversation-key-pattern"

export const WORK_RUN_TRANSFER_PATH = "/api/work-run-transfers"
export const WORK_RUN_TRANSFER_SOURCE_PATH = "/internal/work-run-transfer/source/"
export const WORK_RUN_TRANSFER_REPLY_LIMIT = 65_536
export const WORK_RUN_TRANSFER_OFFER_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000
export const WORK_RUN_TRANSFER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const turnID = /^turn_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const digest = z.string().regex(/^[0-9a-f]{64}$/)
const instant = z.number().int().nonnegative().max(8_640_000_000_000_000)
const sourceFields = { sourceConversation: z.string().regex(KEY_PATTERN), sourceTurnID: z.string().regex(turnID) }

export const workRunTransferSourceSelection = z.strictObject(sourceFields)
export type WorkRunTransferSourceSelection = z.infer<typeof workRunTransferSourceSelection>

const recipientEmail = z.string().trim().min(3).max(254).regex(/^[!-~]+$/).pipe(z.email()).transform(email => email.toLowerCase())
export const workRunTransferOfferInput = z.strictObject({ ...sourceFields, recipientEmail,
  requestID: z.string().regex(WORK_RUN_TRANSFER_ID), expectedReplySHA256: digest })
export type WorkRunTransferOfferInput = z.infer<typeof workRunTransferOfferInput>

export const workRunTransferSource = z.strictObject({ turnID: z.string().regex(turnID), finishedAt: instant, replySHA256: digest })
export type WorkRunTransferSource = z.infer<typeof workRunTransferSource>

export function workRunTransferReplyFits(reply: string): boolean {
  const bytes = new TextEncoder().encode(reply)
  return !!reply.trim() && bytes.byteLength <= WORK_RUN_TRANSFER_REPLY_LIMIT && new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) === reply
}

export const workRunTransferSnapshot = z.strictObject({ source: workRunTransferSource, reply: z.string().refine(workRunTransferReplyFits) })
export type WorkRunTransferSnapshot = z.infer<typeof workRunTransferSnapshot>

export interface WorkRunTransferOffer extends WorkRunTransferSnapshot {
  id: string
  expiresAt: number
  claimedAt: number | null
}

export interface WorkRunTransferResult extends WorkRunTransferSnapshot {
  id: string
  claimedAt: number
}

export interface WorkRunTransferListItem {
  id: string
  finishedAt: number
  claimedAt: number
}

export interface WorkRunTransferRecord {
  id: string
  requestID: string
  sourceConversation: string
  recipientSHA256: string
  expiresAt: number
  source: WorkRunTransferSource
  reply: string | null
  claimedAt: number | null
  claimedTenantID: string | null
  claimedUserID: string | null
}
