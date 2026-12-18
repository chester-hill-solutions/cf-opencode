import { z } from "zod"
import {
  objectiveStoreAssociationSchema, objectiveStoreMapLimit, storeBindingSchema, storeCommit,
  storeHex64, storeIdentitySchema, storeReplacementSchema, storeUUID,
} from "./store-schema"

// Bounded contract for the synthetic local Objective-store mapping controller.
// Callers name verified identity, repository binding and opaque store IDs only;
// no caller-supplied filesystem path crosses this interface.

export const objectiveControllerMaxBodyBytes = 64 * 1024
export const objectiveControllerMaxResponseBytes = 512 * 1024
export const objectiveControllerDefaultTimeoutMs = 5_000
export const objectiveControllerMaxTimeoutMs = 30_000

export const objectiveControllerTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{32,256}$/)
export const objectiveControllerTimeoutSchema = z.int().min(1).max(objectiveControllerMaxTimeoutMs)

const endpointPattern = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/objective-store\/v1\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/

export function validObjectiveControllerEndpoint(value: string): boolean {
  const match = endpointPattern.exec(value)
  if (!match) return false
  const port = Number(match[1])
  return Number.isInteger(port) && port >= 1 && port <= 65_535
}

export const objectiveControllerEndpointSchema = z.string().max(256).refine(validObjectiveControllerEndpoint,
  "Objective controller endpoint must be an authenticated loopback address")

export const objectiveControllerOperations = ["admit", "resolve", "replace", "associations"] as const
export type ObjectiveControllerOperation = (typeof objectiveControllerOperations)[number]

// The repository receipt shape mirrors WorkspaceRepositoryReceipt. The
// service additionally runs parseWorkspaceRepositoryReceipt before dispatch so
// branch, URL and commit semantics are rejected as a 400 malformed request.
export const controllerRepositoryReceiptSchema = z.strictObject({
  schemaVersion: z.literal(1),
  bindingID: storeUUID,
  status: z.literal("bound"),
  repository: z.string().min(1).max(512),
  baseBranch: z.string().min(1).max(512),
  workingBranch: z.string().min(1).max(512),
  baseCommit: storeCommit,
  expectedBaseCommit: storeCommit.optional(),
})
export type ObjectiveControllerRepositoryReceipt = z.infer<typeof controllerRepositoryReceiptSchema>

export const controllerAdmitRequestSchema = z.strictObject({
  identity: storeIdentitySchema,
  repository: controllerRepositoryReceiptSchema,
})
export const controllerResolveRequestSchema = z.strictObject({
  identity: storeIdentitySchema,
  binding: storeBindingSchema,
})
export const controllerReplaceRequestSchema = z.strictObject({
  identity: storeIdentitySchema,
  binding: storeBindingSchema,
  storeID: storeUUID,
  authorization: storeReplacementSchema,
})
export const controllerAssociationsRequestSchema = z.strictObject({})

export const controllerAdmitResultSchema = z.strictObject({
  storeID: storeUUID,
  associationSHA256: storeHex64,
  created: z.boolean(),
})
export const controllerResolveResultSchema = z.strictObject({
  storeID: storeUUID,
  associationSHA256: storeHex64,
})
export const controllerReplaceResultSchema = z.strictObject({
  storeID: storeUUID,
  associationSHA256: storeHex64,
  priorAssociationSHA256: storeHex64,
})
export const controllerAssociationsResultSchema = z.strictObject({
  sequence: z.int().nonnegative(),
  entries: z.array(objectiveStoreAssociationSchema).max(objectiveStoreMapLimit),
})
export const controllerRefusalSchema = z.strictObject({
  error: z.string().min(1).max(200),
})

export type ObjectiveControllerAdmitResult = z.infer<typeof controllerAdmitResultSchema>
export type ObjectiveControllerResolveResult = z.infer<typeof controllerResolveResultSchema>
export type ObjectiveControllerReplaceResult = z.infer<typeof controllerReplaceResultSchema>
export type ObjectiveControllerAssociationsResult = z.infer<typeof controllerAssociationsResultSchema>
