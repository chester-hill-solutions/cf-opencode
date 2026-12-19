import { z } from "zod"

// Shared mapping record schemas. This module stays free of node imports so the
// same validation can serve the controller service and its trusted client.

export const storeHex64 = z.string().regex(/^[0-9a-f]{64}$/)
export const storeUUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
export const storeCommit = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)

export const storeIdentitySchema = z.strictObject({
  key: z.string().min(1).max(256),
  tenantID: z.string().min(1).max(128),
  agentID: z.string().min(1).max(128),
  ownerHash: storeHex64,
  objectiveID: z.string().min(1).max(128),
  turnID: z.string().regex(/^turn_[a-zA-Z0-9_-]{1,120}$/),
  approvalSHA256: storeHex64,
})
export type ObjectiveStoreIdentity = z.infer<typeof storeIdentitySchema>

export const storeBindingSchema = z.strictObject({
  bindingID: storeUUID,
  repository: z.string().min(1).max(512),
  baseBranch: z.string().min(1).max(512),
  workingBranch: z.string().min(1).max(512),
  baseCommit: storeCommit,
  expectedBaseCommit: storeCommit.nullable(),
})
export type ObjectiveStoreBinding = z.infer<typeof storeBindingSchema>

export const objectiveStoreAssociationSchema = z.strictObject({
  state: z.enum(["current", "replaced"]),
  identity: storeIdentitySchema,
  binding: storeBindingSchema,
  storeID: storeUUID,
  recordedAt: z.int().nonnegative(),
  associationSHA256: storeHex64,
  replaces: storeHex64.nullable(),
  replacedBy: storeHex64.nullable(),
})
export type ObjectiveStoreAssociation = z.infer<typeof objectiveStoreAssociationSchema>

export const objectiveStoreMapLimit = 256

export const storeMapIntegritySchema = z.strictObject({
  algorithm: z.literal("hmac-sha256-v1"),
  keyID: z.string().regex(/^[0-9a-f]{16}$/),
  mac: storeHex64,
})

export const storeMapSchema = z.strictObject({
  schemaVersion: z.literal(1),
  sequence: z.int().nonnegative(),
  entries: z.array(objectiveStoreAssociationSchema).max(objectiveStoreMapLimit),
  entriesSHA256: storeHex64,
  integrity: storeMapIntegritySchema.optional(),
})
export type ObjectiveStoreMap = z.infer<typeof storeMapSchema>

export const storeReplacementSchema = z.strictObject({ associationSHA256: storeHex64 })
export type ReplacementAuthorization = z.infer<typeof storeReplacementSchema>
