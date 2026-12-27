/** Durable, recipient-bound offers for transferring a completed Work run. */

import { workRunTransferStoreBackend as backend } from "./blood/api-work-run-transfer-store"
import type { TenancyDatabase } from "./tenancy"
import type { WorkRunTransferListItem, WorkRunTransferRecord, WorkRunTransferSnapshot } from "./work-run-transfer"

interface TransferRow {
  id: string
  request_id: string
  source_conversation: string
  recipient_sha256: string
  expires_at: number
  source_turn_id: string
  source_finished_at: number
  source_reply_sha256: string
  reply: string | null
  claimed_at: number | null
  claimed_tenant_id: string | null
  claimed_user_id: string | null
}

const CONSTANTS = backend.workRunTransferStoreConstants()

export class WorkRunTransferStore {
  constructor(private readonly db: TenancyDatabase) {}

  /** Fetch the canonical offer for an idempotency key without mutation. */
  async offerByRequest(requestID: string): Promise<WorkRunTransferRecord | undefined> {
    const row = await this.db.prepare(
      `SELECT ${CONSTANTS.selectColumns} FROM work_run_transfers WHERE request_id = ?1`,
    ).bind(requestID).first<TransferRow>()
    return backend.workRunTransferStoreRow({ row: row ?? null }) ?? undefined
  }

  /** Read only a live invitation for this recipient or an already owned result. */
  async recipientOffer(input: { id: string; now: number; recipientSHA256: string | null; userID: string; tenantID: string }): Promise<WorkRunTransferRecord | undefined> {
    const row = await this.db.prepare(
      `SELECT ${CONSTANTS.selectColumns} FROM work_run_transfers WHERE id = ?1`,
    ).bind(input.id).first<TransferRow>()
    return backend.workRunTransferStoreRecipientOffer({
      row: row ?? null,
      now: input.now,
      recipientSHA256: input.recipientSHA256,
      userID: input.userID,
      tenantID: input.tenantID,
    }) ?? undefined
  }

  async listClaimed(owner: { userID: string; tenantID: string }): Promise<WorkRunTransferListItem[]> {
    const { results } = await this.db.prepare(
      `SELECT id, source_finished_at AS finishedAt, claimed_at AS claimedAt FROM work_run_transfers
       WHERE claimed_user_id = ?1 AND claimed_tenant_id = ?2 AND claimed_at IS NOT NULL
       ORDER BY claimed_at DESC, id LIMIT ${CONSTANTS.listLimit}`,
    ).bind(owner.userID, owner.tenantID).all<WorkRunTransferListItem>()
    return results
  }

  /** Insert once per request ID, then return the canonical row, including replays. */
  async insert(record: WorkRunTransferRecord): Promise<WorkRunTransferRecord> {
    const gate = backend.workRunTransferStoreReplyGate({ reply: record.reply })
    if (!gate.ok) throw new Error(gate.error)
    // Creation is an operator mutation. Opportunistically clear a bounded
    // number of expired payloads while preserving offer tombstones.
    await this.db.prepare(
      `UPDATE work_run_transfers SET reply = NULL
       WHERE id IN (
         SELECT id FROM work_run_transfers
         WHERE claimed_at IS NULL AND expires_at <= ?1 AND reply IS NOT NULL
         LIMIT ${CONSTANTS.cleanupLimit}
       )`,
    ).bind(Date.now()).run()
    await this.db.prepare(
      `INSERT INTO work_run_transfers (
         id, request_id, source_conversation, recipient_sha256, expires_at,
         source_turn_id, source_finished_at, source_reply_sha256, reply,
         claimed_at, claimed_tenant_id, claimed_user_id
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
       ON CONFLICT(request_id) DO NOTHING`,
    ).bind(
      record.id,
      record.requestID,
      record.sourceConversation,
      record.recipientSHA256,
      record.expiresAt,
      record.source.turnID,
      record.source.finishedAt,
      record.source.replySHA256,
      record.reply,
      record.claimedAt,
      record.claimedTenantID,
      record.claimedUserID,
    ).run()
    const canonical = await this.offerByRequest(record.requestID)
    if (!canonical) throw new Error(CONSTANTS.insertNotRetainedError)
    return canonical
  }

  /**
   * Claim atomically only for a verified account that owns the supplied tenant
   * and agent. Match the exact snapshot verified before the write so a changed
   * reply cannot consume the offer. Concurrent retries return the accepted row.
   */
  async claim(input: {
    id: string
    now: number
    recipientSHA256: string
    userID: string
    tenantID: string
    agentID: string
    email: string
    snapshot: WorkRunTransferSnapshot
  }): Promise<WorkRunTransferRecord | undefined> {
    const normalizedEmail = backend.workRunTransferStoreNormalizeEmail({ email: input.email }).email
    await this.db.prepare(
      `UPDATE work_run_transfers
       SET claimed_at = ?2, claimed_tenant_id = ?5, claimed_user_id = ?4
       WHERE id = ?1 AND claimed_at IS NULL AND expires_at > ?2
         AND recipient_sha256 = ?3 AND reply = ?8 AND source_reply_sha256 = ?9
         AND source_turn_id = ?10 AND source_finished_at = ?11
         AND EXISTS (
           SELECT 1 FROM "user" u
           WHERE u.id = ?4 AND u.email_verified = 1
             AND lower(trim(u.email)) = ?7
         )
         AND EXISTS (
           SELECT 1 FROM tenants t
           WHERE t.id = ?5 AND t.owner_user_id = ?4
         )
         AND EXISTS (
           SELECT 1 FROM agents a
           WHERE a.id = ?6 AND a.tenant_id = ?5
         )`,
    ).bind(
      input.id,
      input.now,
      input.recipientSHA256,
      input.userID,
      input.tenantID,
      input.agentID,
      normalizedEmail,
      input.snapshot.reply,
      input.snapshot.source.replySHA256,
      input.snapshot.source.turnID,
      input.snapshot.source.finishedAt,
    ).run()

    const row = await this.db.prepare(
      `SELECT ${CONSTANTS.selectColumns} FROM work_run_transfers
       WHERE id = ?1
         AND EXISTS (
           SELECT 1 FROM "user" u
           WHERE u.id = ?2 AND u.email_verified = 1
         )
         AND EXISTS (
           SELECT 1 FROM tenants t
           WHERE t.id = ?3 AND t.owner_user_id = ?2
         )
         AND EXISTS (
           SELECT 1 FROM agents a
           WHERE a.id = ?4 AND a.tenant_id = ?3
         )`,
    ).bind(input.id, input.userID, input.tenantID, input.agentID).first<TransferRow>()
    return backend.workRunTransferStoreClaimedRow({
      row: row ?? null,
      userID: input.userID,
      tenantID: input.tenantID,
    }) ?? undefined
  }
}
