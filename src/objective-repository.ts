import { z } from "zod"
import { objectiveVersions } from "./objective-acceptance"
import { budgetPort, dispatchBlock, issue, type StoredObjective } from "./objective-admission"
import { exceedsObjectiveBudget } from "./objective-authority"
import { objectiveID } from "./objective-record"
import { modelReservationUSD } from "./provider-channel/model"
import type { HarnessSettings } from "./settings"
import { reservationTotals } from "./settings-reservations"

export const repositoryCallLimit = 3
export const repositoryEnvelopeUSD = modelReservationUSD * repositoryCallLimit
const hash = z.string().regex(/^[a-f0-9]{64}$/)
export const approvalSchema = z.strictObject({
  approvalID: z.uuidv4(), objectiveID, objectiveRevision: z.int().positive(), ownerHash: hash,
  settingsVersion: z.int().positive(), providerRevision: z.int().positive(),
  fingerprint: hash, digest: hash, inputSHA256: hash, criteriaSHA256: hash,
  orderDigest: z.string().regex(/^[a-f0-9]{32}$/), budgetUSD: z.number().finite().positive(),
  key: z.string().max(256), turnID: z.string().regex(/^turn_[a-zA-Z0-9_-]{1,120}$/),
  sessionID: z.string().regex(/^ses_[a-zA-Z0-9_-]{1,120}$/),
})
export type RepositoryApproval = z.infer<typeof approvalSchema>
export const repositoryBinding = z.strictObject({ approval: approvalSchema, claimed: z.boolean() })
export const repositoryAction = z.union([
  z.strictObject({ mode: z.literal("inspect") }),
  z.strictObject({ mode: z.literal("review"), approval: approvalSchema, replacesApprovalID: z.uuidv4().optional() }),
  z.strictObject({ mode: z.literal("admit"), approval: approvalSchema }),
])

type Scope = StoredObjective & {
  txn: DurableObjectTransaction; key: string; settings: HarnessSettings
  creatorHash?: string; repository?: z.infer<typeof repositoryBinding>
}

const stale = () => issue(409, "Repository approval unavailable.")

async function matchesRevision({ record, settings, creatorHash }: Scope, approval: RepositoryApproval) {
  if (creatorHash !== approval.ownerHash || dispatchBlock(record, settings)) return false
  const saved = await objectiveVersions(record)
  return record.objectiveID === approval.objectiveID && saved.objectiveRevision === approval.objectiveRevision &&
    saved.inputSHA256 === approval.inputSHA256 && saved.criteriaSHA256 === approval.criteriaSHA256 &&
    settings.version === approval.settingsVersion && settings.onboarding.providerRevision === approval.providerRevision &&
    !exceedsObjectiveBudget(repositoryEnvelopeUSD, approval.budgetUSD) &&
    !exceedsObjectiveBudget(approval.budgetUSD, record.current.spendCeilingUSD)
}

// Read the same ledger under the Settings transaction. This preflight does
// not take a second hold. The broker reserves each inference before sending.
async function headroom({ txn, settings }: Scope, approval: RepositoryApproval) {
  const now = Date.now()
  const current = await txn.get<HarnessSettings>("settings")
  if (!current || current.version !== approval.settingsVersion || current.dailyBudgetUSD !== settings.dailyBudgetUSD) return false
  const totals = await reservationTotals(budgetPort(txn), approval.key, new Date(now).toISOString().slice(0, 10), now)
  return totals.kind === "totals" && Number.isFinite(settings.dailyBudgetUSD) &&
    !exceedsObjectiveBudget(totals.actualUSD + totals.reservedUSD + repositoryEnvelopeUSD, settings.dailyBudgetUSD)
}

type Write = Exclude<z.infer<typeof repositoryAction>, { mode: "inspect" }>

// Explicit compare-and-swap. A renewed grant cannot revive a consumed attempt.
function replaceApproval(saved: Scope["repository"], previous: string, next: string) {
  if (!saved || saved.claimed || saved.approval.approvalID !== previous || previous === next) return stale()
  return undefined
}

function existingApproval(saved: Scope["repository"], input: Write) {
  if (input.mode === "review" && input.replacesApprovalID) {
    return replaceApproval(saved, input.replacesApprovalID, input.approval.approvalID)
  }
  if (!saved) return input.mode === "admit" ? stale() : undefined
  const approval = input.mode === "review" ? { ...input.approval, approvalID: saved.approval.approvalID } : input.approval
  if (JSON.stringify(saved.approval) !== JSON.stringify(approval)) return stale()
  return saved.claimed || input.mode === "review" ? Response.json({ approval, created: false }) : undefined
}

/** Private Settings port only. Review and consumption are separate commits.
 * Text and repository attempts share the same serialized objective head. */
export async function storeRepositoryApproval(scope: Scope, input: z.infer<typeof repositoryAction>) {
  const { record, repository, txn, key } = scope
  if (scope.link) return stale()
  if (input.mode === "inspect") return Response.json({ record, repository })
  const { approval } = input
  if (!await matchesRevision(scope, approval)) return stale()
  const prior = existingApproval(repository, input)
  if (prior) return prior
  if (!await headroom(scope, approval)) return stale()
  const head = await txn.get<object>(key)
  if (!head) return stale()
  const claimed = input.mode === "admit"
  await txn.put(key, { ...head, repository: { approval, claimed } })
  return Response.json({ approval, created: claimed })
}
