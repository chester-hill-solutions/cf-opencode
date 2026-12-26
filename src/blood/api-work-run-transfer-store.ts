import { isolatedJson, callOut, wasm } from "./runtime.js"

export interface WorkRunTransferStoreConstantsJson {
  selectColumns: string
  replyLimit: number
  listLimit: number
  cleanupLimit: number
  replyTooLargeError: string
  insertNotRetainedError: string
}

export interface WorkRunTransferStoreReplyGateJson {
  ok: boolean
  error: string
}

export interface WorkRunTransferStoreEmailJson {
  email: string
}

export interface WorkRunTransferStoreSourceJson {
  turnID: string
  finishedAt: number
  replySHA256: string
}

export interface WorkRunTransferStoreRecordJson {
  id: string
  requestID: string
  sourceConversation: string
  recipientSHA256: string
  expiresAt: number
  source: WorkRunTransferStoreSourceJson
  reply: string | null
  claimedAt: number | null
  claimedTenantID: string | null
  claimedUserID: string | null
}

export const workRunTransferStoreBackend = {
  workRunTransferStoreConstants(): WorkRunTransferStoreConstantsJson {
    return JSON.parse(callOut((out, outLength) =>
      wasm.work_run_transfer_store_constants(0, 0, out, outLength))) as WorkRunTransferStoreConstantsJson
  },
  workRunTransferStoreReplyGate(input: { reply: string | null }): WorkRunTransferStoreReplyGateJson {
    return isolatedJson(input, local => local.work_run_transfer_store_reply_gate)
  },
  workRunTransferStoreNormalizeEmail(input: { email: string }): WorkRunTransferStoreEmailJson {
    return isolatedJson(input, local => local.work_run_transfer_store_normalize_email)
  },
  workRunTransferStoreRow(input: { row: unknown }): WorkRunTransferStoreRecordJson | null {
    return isolatedJson(input, local => local.work_run_transfer_store_row)
  },
  workRunTransferStoreRecipientOffer(input: {
    row: unknown
    now: number
    recipientSHA256: string | null
    userID: string
    tenantID: string
  }): WorkRunTransferStoreRecordJson | null {
    return isolatedJson(input, local => local.work_run_transfer_store_recipient_offer)
  },
  workRunTransferStoreClaimedRow(input: {
    row: unknown
    userID: string
    tenantID: string
  }): WorkRunTransferStoreRecordJson | null {
    return isolatedJson(input, local => local.work_run_transfer_store_claimed_row)
  },
}
