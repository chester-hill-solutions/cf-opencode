import { z } from "zod"
import type { Env } from "../env"
import {
  readApprovedRepositoryResult, readApprovedRepositorySource, verifiedRepositoryIdentity,
  type RecoveryRequest, type RepositoryIdentity,
} from "./repository-admission"
import { denied } from "./repository-broker-authority"
import type { RepositoryResult } from "./repository-result"
import { digest, parse, type Reader } from "./repository-result-proof"
import type { RepositorySourceEvidence, RepositorySourceSnapshot } from "./repository-source-snapshot"

export const selectionKey = "repository-selection:v1"
const selection = z.strictObject({ operationID: z.string(), parentRevision: z.uuidv4(), revisionID: z.uuidv4() })
export type RepositorySelection = z.infer<typeof selection>

function checked(turnID: string, input: unknown) {
  const value = parse(selection, input)
  if (value.operationID !== turnID + ":patch_contract" || value.parentRevision === value.revisionID) throw denied()
  return value
}

// The host records a locator, not a signature over Stow or proof of availability.
type Seal = { turnID: string }
export async function recordSelection(txn: DurableObjectTransaction, seal: Seal, input: RepositorySelection) {
  const value = checked(seal.turnID, input)
  if (await txn.get(selectionKey) !== undefined) throw denied()
  await txn.put(selectionKey, { sealSHA256: await digest(seal), selection: value })
  return value
}

export async function recordedSelection(storage: Reader, seal: Seal) {
  const saved = await storage.get<{ sealSHA256: string; selection: RepositorySelection }>(selectionKey)
  if (saved === undefined) return
  if (saved?.sealSHA256 !== await digest(seal)) throw denied()
  return checked(seal.turnID, saved.selection)
}

type Reconstruction = RepositorySelection & {
  status: "committed" | "unknown" | "conflict"
  check: { checker: string; pass: boolean }
}
type Reconstruct = (input: Omit<RepositorySourceEvidence, "historical"> & {
  selection: RepositorySelection; identity: RepositoryIdentity
}) => Promise<Reconstruction>

function matchesSource(result: RepositoryResult, snapshot: RepositorySourceSnapshot) {
  const fields = ["turnID", "objectiveID", "objectiveRevision", "criteria", "assignment", "base", "tree", "workspace", "patch"] as const
  return fields.every(field => snapshot[field] === result[field])
}

function matchesApproval(snapshot: RepositorySourceSnapshot, identity: RepositoryIdentity) {
  return snapshot.approvalSHA256 === identity.approvalSHA256 && snapshot.turnID === identity.turnID &&
    snapshot.objectiveID === identity.objectiveID
}

function matchesOperation(result: RepositoryResult, expected: RepositorySelection, observed: Reconstruction) {
  return observed.status === "committed" && observed.operationID === expected.operationID &&
    observed.parentRevision === expected.parentRevision && observed.revisionID === expected.revisionID &&
    observed.check?.checker === result.checker && observed.check.pass === (result.check === "passed")
}

/** Private host dependency, never part of the caller's request. It must look up
 * the committed operation and independently reconstruct both revisions. */
export async function readRepositoryContinuity(env: Env, request: RecoveryRequest, reconstruct: Reconstruct) {
  const result = await readApprovedRepositoryResult(env, request)
  const selection = result.recordedSelection
  if (!selection || result.historical || result.check === "missing") throw denied()
  const { snapshot, binding, patch, historical } = await readApprovedRepositorySource(env, request)
  if (historical || !matchesSource(result, snapshot)) throw denied()
  const identity = await verifiedRepositoryIdentity(env, request)
  // Source and owner identity come from separate reads. Join them before handing off patch bytes.
  if (!matchesApproval(snapshot, identity)) throw denied()
  const observed = await reconstruct({ selection: { ...selection }, snapshot, binding, patch, identity: { ...identity } })
  if (!matchesOperation(result, selection, observed)) throw denied()
  // Recheck owner, approval, original seal and settlement after external I/O.
  const [current, currentIdentity] = await Promise.all([
    readApprovedRepositoryResult(env, request), verifiedRepositoryIdentity(env, request),
  ])
  if (await digest(current) !== await digest(result) || await digest(currentIdentity) !== await digest(identity)) throw denied()
  return { schemaVersion: 1 as const, result: current, selection }
}
