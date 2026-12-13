import { expect } from "vitest"
import { orders } from "../../integrations/harness/objective-spec"
import { sha256Hex } from "../../src/control-auth"
import { objectiveDecisionPacket } from "../../src/objective-acceptance"
import { assessObjectiveEvidence } from "../../src/objective-evidence"
import type { ObjectiveRecord } from "../../src/objective-record"
import { repositoryAuthority, type RepositoryHost } from "../../src/provider-channel/repository-broker-authority"
import { readSession } from "../../src/provider-channel/repository-broker-calls"
import type { repositorySpend } from "../../src/provider-channel/repository-spend"
import { activeRepositorySession } from "../../src/provider-channel/repository-turn"
import type { ConversationStore } from "../../src/state"
import type { AgentRef } from "../../src/tenancy"
import { turnDigest } from "../../src/turns"

type Spend = Awaited<ReturnType<typeof repositorySpend>>
interface Output { workspace: string; patch: string; checker: string }
interface Inputs { assignment: string; criteria: string }
export interface Proof extends Output {
  completed: boolean
  check?: Output & Inputs & { pass: boolean }
}

export function fixtureRecord(actor: AgentRef, objectiveID: string): ObjectiveRecord {
  return {
    schemaVersion: 1, ...actor, objectiveID, history: [],
    current: { revision: 1, workOrder: orders.contract, recordedAt: Date.now(), spendCeilingUSD: 0.798, unresolvedDecisions: [] },
  }
}

export async function approvedTask(record: ObjectiveRecord) {
  const packet = await objectiveDecisionPacket(record)
  // No production check selection or result binding exists in this rehearsal.
  expect(packet).toMatchObject({ accepted: false, reason: "result_unbound", costUSD: null })
  return sha256Hex(JSON.stringify([packet.inputSHA256, packet.criteriaSHA256]))
}

async function orderMatches(store: ConversationStore, turnID: string, sessionID: string, record: ObjectiveRecord) {
  const row = await store.getTurn(turnID)
  if (!row || row.sessionID !== sessionID || row.delivery !== "queue") return false
  const workOrder = await store.turnWorkOrder(row)
  if (!workOrder || workOrder.goal !== orders.contract.goal) return false
  const digest = (order: typeof workOrder) => turnDigest({ delivery: "queue", text: order.goal, workOrder: order })
  return row.digest === await digest(workOrder) && row.digest === await digest(record.current.workOrder)
}

async function boundSession(host: RepositoryHost) {
  const saved = await readSession(host)
  const authority = await repositoryAuthority(host).catch(() => undefined)
  if (!authority || authority.fingerprint !== saved.fingerprint || authority.generation !== saved.generation) return
  const { turnID, slot } = saved.allocation
  const sessionID = await activeRepositorySession(host.storage, turnID, authority.receipt)
  if (!sessionID || saved.sessionID !== sessionID || slot !== "contract") return
  return { authority, saved }
}

// Read the same host-owned authority and Work records before dispatch and
// after cold recovery. This inspection cannot reopen a sealed broker slot.
export async function reviewPlan(host: RepositoryHost, store: ConversationStore, record: ObjectiveRecord) {
  const current = await host.current()
  if (current?.intent.digest !== await approvedTask(record)) return
  const session = await boundSession(host)
  if (!session) return
  const { authority, saved } = session
  const { sessionID, allocation: { turnID, objectiveID } } = saved
  if (objectiveID !== record.objectiveID || turnID !== current.turnID) return
  if (!await orderMatches(store, turnID, sessionID, record)) return
  const { workingBranch: branch, baseCommit } = authority.receipt
  const assignment = await sha256Hex(JSON.stringify([authority.fingerprint, sessionID, saved.generation, branch, baseCommit]))
  const { criteriaSHA256: criteria } = await objectiveDecisionPacket(record)
  const goal = await sha256Hex(record.current.workOrder.goal)
  return { goal, tenantID: record.tenantID, agentID: record.agentID, runID: objectiveID, branch, assignment, criteria, turnID }
}

type Plan = Awaited<ReturnType<typeof reviewPlan>>

function completeEvidence({ assignment, criteria }: Inputs, { checker, workspace, patch }: Output) {
  return [assignment, criteria, checker, workspace, patch].every(s => typeof s === "string" && /^[0-9a-f]{64}$/.test(s))
}

function freshness(plan: Inputs, proof: Proof, check: NonNullable<Proof["check"]>) {
  const inputs = ({ assignment, criteria, checker }: Inputs & { checker: string }) =>
    [{ id: "assignment", revision: assignment }, { id: "criteria", revision: criteria }, { id: "checker", revision: checker }]
  const output = ({ workspace, patch }: Output) => ({ id: "change", revision: JSON.stringify([workspace, patch]) })
  const match = assessObjectiveEvidence({
    facts: [...inputs({ ...plan, checker: proof.checker }).map(input => ({ kind: "input" as const, ...input })),
      { kind: "output", ...output(proof) }],
    history: [{ id: "review", source: check.pass ? "verified" : "observed", output: output(check), builtFrom: inputs(check) }],
  }).outputs[0]
  if (!match) return "unverified"
  if (match.status === "stale" || match.reason === "output_changed") return "stale"
  if (!check.pass) return "failed"
  return match.status === "current" ? "verified-local" : "unverified"
}

function settledCalls({ attempts, knownUSD }: Spend) {
  if (new Set(attempts.map(item => item.reservationID)).size !== attempts.length) return false
  if (attempts.reduce((sum, item) => sum + (item.costUSD ?? 0), 0) !== knownUSD) return false
  return attempts.every(item => item.phase === "settled" && item.ledgerConfirmed && item.costUSD !== null && item.costUSD > 0)
}

function settled(spend: Spend) {
  return spend.ledgerConfirmed && spend.costUSD !== null && spend.costUSD === spend.knownUSD &&
    spend.overEnvelope === false && spend.unconfirmedReservationUSD === 0 &&
    spend.costUSD <= spend.envelopeUSD && settledCalls(spend)
}

function assessCheck(plan: Inputs, proof: Proof) {
  const { check } = proof
  if (!check || typeof check.pass !== "boolean") return "unverified"
  if (!completeEvidence(plan, proof) || !completeEvidence(check, check)) return "unverified"
  return freshness(plan, proof, check)
}

export function verdict(plan: Plan, spend: Spend, proof: Proof) {
  if (!settled(spend)) return "unsettled"
  if (proof.completed !== true || spend.stop !== "recovery") return "interrupted"
  if (!plan || plan.turnID !== spend.turnID || plan.runID !== spend.objectiveID || spend.slot !== "contract") return "unbound"
  if (spend.attempts.length !== 3 || spend.envelopeUSD !== 0.798) return "unverified"
  return assessCheck(plan, proof)
}
