import { z } from "zod"
import type { WorkspaceCheckExecution } from "../../../src/workspace-check-dispatch"
import { parseWorkspaceCheckLocalReceipt } from "./workspace-check"
import { uuid, digest as digestPattern } from "../../../src/workspace-fields"

const id = z.string().regex(uuid)
const digest = z.string().regex(digestPattern)
const time = z.int().nonnegative()
const execution = z.strictObject({
  schemaVersion: z.literal(1),
  requestID: id,
  status: z.enum(["queued", "claimed", "completed"]),
  queuedAt: time,
  target: z.strictObject({
    channel: z.string().regex(/^[A-Z0-9]{1,64}$/),
    replyTs: z.string().regex(/^[0-9]+\.[0-9]+$/).optional(),
  }).nullable(),
  attempt: z.strictObject({ attemptID: id, collectorID: id, claimRequestID: id, claimedAt: time }).nullable(),
  receipt: z.unknown().transform(parseWorkspaceCheckLocalReceipt).nullable(),
  completedAt: time.nullable(),
  completionSHA256: digest.nullable(),
  cleanupReconciledAt: time.nullable(),
  logs: z.strictObject({ key: z.string().refine(value => value.length <= 512), sha256: digest }).nullable(),
  notification: z.strictObject({
    status: z.enum(["not_requested", "pending", "delivered"]), attempts: time.max(32), nextAttemptAt: time,
  }),
  machineIdentitySHA256: digest.nullish().transform(value => value ?? null),
  machinePlatform: z.enum(["linux/amd64", "linux/arm64"]).nullish().transform(value => value ?? null),
})

function consistentCompletion(row: WorkspaceCheckExecution) {
  if (row.status !== "completed") {
    return !row.receipt && row.completedAt === null && !row.completionSHA256 && !row.logs
  }
  return row.receipt?.request.requestID === row.requestID && row.completedAt !== null &&
    row.completedAt >= row.queuedAt && !!row.completionSHA256 && !!row.logs
}

function consistentDispatch(row: WorkspaceCheckExecution) {
  if ((row.status === "queued") !== (row.attempt === null)) return false
  if (row.cleanupReconciledAt !== null && (row.status === "queued" || row.cleanupReconciledAt < row.queuedAt)) return false
  if (!row.target && row.notification.status !== "not_requested") return false
  if (row.notification.status === "pending" && row.status !== "completed") return false
  return (row.machineIdentitySHA256 === null) === (row.machinePlatform === null)
}

export function parseWorkspaceCheckExecution(value: unknown): WorkspaceCheckExecution {
  const result = execution.safeParse(value)
  if (!result.success || !consistentDispatch(result.data) || !consistentCompletion(result.data)) {
    throw new Error("Check collector metadata is invalid.")
  }
  return result.data
}
