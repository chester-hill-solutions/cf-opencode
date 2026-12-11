import { z } from "zod"
import {
  WORK_RUN_TRANSFER_ID, WORK_RUN_TRANSFER_PATH, workRunTransferSnapshot, type WorkRunTransferResult,
} from "../../src/work-run-transfer"
import { api, ApiError } from "../shared/api"

export type WorkRunTarget = { kind: "offer" | "result"; id: string | null }
type ValidTarget = WorkRunTarget & { id: string }
export type ClaimFailure = "unavailable" | "retry"

export function workRunTarget(hash: string): WorkRunTarget | null {
  const match = /^#(claim|result)(?:=(.*))?$/.exec(hash)
  if (!match) return null
  const id = match[2]
  return { kind: match[1] === "claim" ? "offer" : "result", id: id && WORK_RUN_TRANSFER_ID.test(id) ? id : null }
}

const timestamp = z.number().int().nonnegative().max(8_640_000_000_000_000)
const transfer = workRunTransferSnapshot.extend({ id: z.string().regex(WORK_RUN_TRANSFER_ID) })
const offerResponse = z.object({ offer: transfer.extend({ expiresAt: timestamp, claimedAt: timestamp.nullable() }) })
const resultResponse = z.object({ result: transfer.extend({ claimedAt: timestamp }) })
const resultList = z.object({ results: z.array(z.object({
  id: z.string().regex(WORK_RUN_TRANSFER_ID), finishedAt: timestamp, claimedAt: timestamp,
})).max(20) })

export type ClaimedWorkResult = z.infer<typeof resultList>["results"][number]

export function workRunResultLink(id: string): string {
  return `/workspace/#result=${id}`
}

function verifyIdentity<T extends { id: string }>(response: T, id: string): T {
  if (response.id !== id) throw new Error("The Work result could not be verified.")
  return response
}

export async function readWorkRunTransfer({ id, kind }: ValidTarget, signal: AbortSignal) {
  const path = `${WORK_RUN_TRANSFER_PATH}/${kind === "offer" ? "offers" : "results"}/${id}`
  const payload = await api<unknown>("", path, { signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]) })
  return kind === "offer"
    ? { type: "offer" as const, offer: verifyIdentity(offerResponse.parse(payload).offer, id) }
    : { type: "result" as const, result: verifyIdentity(resultResponse.parse(payload).result, id) }
}

export async function claimWorkRun(id: string, signal: AbortSignal): Promise<WorkRunTransferResult> {
  const payload = await api<unknown>("", `${WORK_RUN_TRANSFER_PATH}/offers/${id}/claim`, {
    method: "POST", signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]),
  })
  return verifyIdentity(resultResponse.parse(payload).result, id)
}

export async function readClaimedWorkResults(signal: AbortSignal): Promise<ClaimedWorkResult[]> {
  const payload = await api<unknown>("", `${WORK_RUN_TRANSFER_PATH}/results`, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  })
  return resultList.parse(payload).results
}

export function workRunFailure(cause: unknown): ClaimFailure {
  return cause instanceof ApiError && [401, 403, 404, 410].includes(cause.status) ? "unavailable" : "retry"
}
