import { z } from "zod"
import type { WorkspaceObjectAPI } from "../runtime/stow/workspace.mjs"
import type { ArchiveRepository } from "../src/conversation/archive-repository"
import { CHECKPOINT_RETRY_LIMIT } from "../src/conversation/lifecycle-handlers"

const pin = z.strictObject({ workspaceID: z.uuid(), revisionID: z.uuid(), sha256: z.string().regex(/^[a-f0-9]{64}$/) })
const ownerID = z.string().regex(/^[A-Za-z0-9_.:-]{1,256}$/)
export const identity = z.strictObject({
  requestID: z.uuid().lowercase(),
  turn: z.strictObject({ sessionID: ownerID, turnID: ownerID, operationID: ownerID }),
  checkpoint: pin,
})
export const operation = z.strictObject({
  identity, token: z.uuid(), epoch: z.int().positive(), attempts: z.int().min(0).max(CHECKPOINT_RETRY_LIMIT),
  status: z.enum(["pending", "cancelled", "exhausted", "verified"]),
  receipt: z.strictObject({ checkpoint: pin, key: z.string(), size: z.int().positive(), version: z.string() }).optional(),
})
export type Operation = z.infer<typeof operation>

/** Host-only authority for one original request. Never reconstructed from a wake or archive. */
export type CheckpointRetryBinding = z.infer<typeof identity> & {
  source: WorkspaceObjectAPI
  archive: Pick<ArchiveRepository, "put" | "get" | "head">
  key: CryptoKey
  conversationID: string
}

export interface CheckpointRetryControl {
  schedule(at?: number): Promise<Operation>
  cancel(): Promise<Operation | undefined>
  status(): Promise<Operation | undefined>
}
