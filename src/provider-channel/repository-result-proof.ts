import { z } from "zod"
import { sha256Hex } from "../control-auth"
import type { ConversationState } from "../conversation-state"
import { objectiveVersions } from "../objective-acceptance"
import type { ObjectiveRecord } from "../objective-record"
import type { RepositoryApproval } from "../objective-repository"
import { repositoryStatus } from "./repository-approval"
import { denied, envelopeUSD, type RepositoryHost } from "./repository-broker-authority"
import { brokerState, type Session } from "./repository-turn"

export const pinKey = "repository-check-pin:v1"
export const checkKey = "repository-check-proof:v1"
export const resultKey = "repository-result:v1"
export type Reader = Pick<RepositoryHost["storage"], "get">
export type Source = { record: ObjectiveRecord; approval: RepositoryApproval }

const hash = z.string().regex(/^[a-f0-9]{64}$/)
const oid = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/)
const pinSchema = z.strictObject({
  assignment: hash, criteria: hash, checker: hash, publicKey: hash, base: oid,
  approvalSHA256: hash, bindingSHA256: hash,
})
export const observation = z.strictObject({
  tree: oid, workspace: hash, patch: hash, checker: hash, completed: z.boolean(),
})
const signed = observation.extend({
  assignment: hash, criteria: hash, pass: z.boolean(), signature: z.string().regex(/^[a-f0-9]{128}$/),
})
export type Pin = z.infer<typeof pinSchema>
export type RepositoryCheck = z.infer<typeof signed>
export type RepositoryProof = z.infer<typeof observation>
export const digest = (value: unknown) => sha256Hex(JSON.stringify(value))

export function parse<T>(schema: z.ZodType<T>, value: unknown) {
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw denied()
  return parsed.data
}

function sameSession(session: Session, { approval, record }: Source) {
  const { allocation, actor } = session
  return allocation.slot === "contract" && allocation.objectiveID === approval.objectiveID && allocation.turnID === approval.turnID &&
    allocation.envelopeUSD === envelopeUSD && actor.tenantID === record.tenantID && actor.agentID === record.agentID &&
    session.scope.conversationID === approval.key && session.sessionID === approval.sessionID &&
    session.fingerprint === approval.fingerprint && session.revision === approval.providerRevision
}

async function approvedVersion({ record, approval }: Source) {
  const current = [...record.history, record.current].find(row => row.revision === approval.objectiveRevision)
  if (!current || current.workOrder.goal !== "Change contract.json to mills." ||
    current.workOrder.acceptanceCriteria !== "One dollar equals 1000 mills.") throw denied()
  const version = await objectiveVersions({ ...record, current })
  if (version.inputSHA256 !== approval.inputSHA256 || version.criteriaSHA256 !== approval.criteriaSHA256) throw denied()
}

function boundRepository(state?: ConversationState) {
  const binding = state?.workspaceRepository
  if (binding?.status !== "bound" || !binding.baseCommit) throw denied()
  return binding
}

export async function readWork(storage: Reader, source: Source) {
  const [session, state, status] = await Promise.all([
    storage.get<Session>(brokerState), storage.get<ConversationState>("state"), repositoryStatus(storage, source.approval),
    approvedVersion(source),
  ])
  if (!session?.generation || !sameSession(session, source) || status === "unresolved") throw denied()
  const turn = state?.turns?.find(turn => turn.id === source.approval.turnID)
  const binding = boundRepository(state)
  if (!turn) throw denied()
  const [assignment, bindingSHA256, approvalSHA256] = await Promise.all([
    digest([session.fingerprint, session.sessionID, session.generation, binding.workingBranch, binding.baseCommit]),
    digest(binding), digest(source.approval),
  ])
  const identity = { assignment, approvalSHA256, bindingSHA256, criteria: source.approval.criteriaSHA256, base: binding.baseCommit }
  return { session, turn, binding, identity, status, objectiveRevision: source.approval.objectiveRevision }
}

export function parsePin(identity: Awaited<ReturnType<typeof readWork>>["identity"], saved: unknown) {
  const pin = parse(pinSchema, saved)
  const expected = parse(pinSchema, { ...identity, checker: pin.checker, publicKey: pin.publicKey })
  if (JSON.stringify(expected) !== JSON.stringify(pin)) throw denied()
  return pin
}

export async function requireCheckPin(host: RepositoryHost, session: Session) {
  if (session.allocation.slot !== "contract") return
  const [stored, state] = await Promise.all([
    host.storage.get(pinKey), host.storage.get<ConversationState>("state"),
  ])
  const pin = parse(pinSchema, stored)
  const binding = state?.workspaceRepository
  if (!session.generation || !binding) throw denied()
  const expected = await digest([session.fingerprint, session.sessionID, session.generation, binding.workingBranch, binding.baseCommit])
  if (expected !== pin.assignment || await digest(binding) !== pin.bindingSHA256) throw denied()
}

function bytes(hex: string) {
  return Uint8Array.from(hex.match(/../g) ?? [], pair => Number.parseInt(pair, 16))
}

/** The private checker holds the signing key outside Work and the guest.
 * Never accept an unsigned pass or completion claim from the result writer. */
export async function verifyCheck(pin: Pin, value: unknown) {
  const check = parse(signed, value)
  const { assignment, criteria, checker, tree, workspace, patch, pass, completed, signature } = check
  if (assignment !== pin.assignment || criteria !== pin.criteria || checker !== pin.checker) throw denied()
  const message = JSON.stringify(["repository-check-v1", assignment, criteria, checker, tree, workspace, patch, pass, completed])
  const key = await crypto.subtle.importKey("raw", bytes(pin.publicKey), "Ed25519", false, ["verify"])
  if (!await crypto.subtle.verify("Ed25519", key, bytes(signature), new TextEncoder().encode(message))) throw denied()
  return check
}
