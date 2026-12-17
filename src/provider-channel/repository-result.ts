import type { Env } from "../env"
import { ConversationStore } from "../state"
import { recoveryContext, type RecoveryHost, type RecoveryRequest } from "./repository-admission"
import { approvalFor, approvalStore, sameApproval } from "./repository-approval"
import { callLimit, denied, envelopeUSD, repositoryGrant, type RepositoryHost } from "./repository-broker-authority"
import { recordedSelection, recordSelection, type RepositorySelection } from "./repository-continuity"
import { confirmedRepositoryCosts } from "./repository-result-ledger"
import {
  checkKey, digest, observation, parse, parsePin, pinKey, readWork, resultKey, verifyCheck,
  type Pin, type Reader, type RepositoryCheck, type RepositoryProof, type Source,
} from "./repository-result-proof"
import type { Session } from "./repository-turn"

export type { RepositoryCheck, RepositoryProof }
type Work = Awaited<ReturnType<typeof readWork>>
type Costs = Awaited<ReturnType<typeof confirmedRepositoryCosts>>
const identical = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

async function liveSource(host: RepositoryHost): Promise<Source> {
  const grant = await repositoryGrant(host)
  const { record, repository } = await approvalStore(host, grant)
  if (!repository?.claimed) throw denied()
  const { approval } = repository
  if (!sameApproval(approval, await approvalFor(grant, record, approval))) throw denied()
  return { record, approval }
}

/** The trusted host selects the independent checker before the first broker
 * call. Only its public verification key enters Work, never the signing key. */
export async function pinRepositoryCheck(host: RepositoryHost, checker: string, publicKey: string) {
  const source = await liveSource(host)
  return host.storage.transaction(async txn => {
    const [work, prior] = await Promise.all([readWork(txn, source), txn.get(pinKey)])
    if (work.status !== "running" || work.session.calls.length || work.session.stop || work.turn.cancellation?.requested) throw denied()
    const pin = parsePin(work.identity, { ...work.identity, checker, publicKey })
    if (prior !== undefined && !identical(prior, pin)) throw denied()
    if (prior === undefined) await txn.put(pinKey, pin)
    return { assignment: pin.assignment, criteria: pin.criteria, checker }
  })
}

async function pinned(storage: Reader, source: Source) {
  const [work, saved] = await Promise.all([readWork(storage, source), storage.get(pinKey)])
  return { ...work, pin: parsePin(work.identity, saved) }
}

/** An independent signature binds the criterion and completion observation
 * to one frozen assignment. A matching retry cannot replace the first check. */
export async function recordRepositoryCheck(host: RepositoryHost, input: RepositoryCheck) {
  const source = await liveSource(host)
  await host.storage.transaction(async txn => {
    const [work, prior, result] = await Promise.all([pinned(txn, source), txn.get(checkKey), txn.get(resultKey)])
    if (!work.session.stop) throw denied()
    const check = await verifyCheck(work.pin, input)
    if (prior !== undefined) {
      if (!identical(prior, check)) throw denied()
      return
    }
    if (result !== undefined || work.status !== "running") throw denied()
    await txn.put(checkKey, check)
  })
}

function matchEvidence(pin: Pin, proof: RepositoryProof, check: RepositoryCheck) {
  if (proof.checker !== pin.checker) throw denied()
  if (proof.completed !== check.completed || proof.workspace !== check.workspace ||
    proof.tree !== check.tree || proof.patch !== check.patch) throw denied()
}

function classify(session: Session, check: RepositoryCheck, costs: Costs, cancelled: boolean) {
  if (costs.costUSD === null) return "unsettled"
  if (cancelled || !check.completed || session.stop !== "recovery") return "interrupted"
  if (costs.heldUSD || costs.settledCalls !== callLimit || costs.costUSD > envelopeUSD) throw denied()
  return check.pass ? "verified-local" : "failed"
}

function project(work: Work & { pin: Pin }, costs: Costs, historical: boolean, check?: RepositoryCheck) {
  const { session, turn, pin } = work
  const { knownUSD, costUSD, heldUSD, settledCalls } = costs
  const cancellation = turn.cancellation?.observedStop ? "observed" : turn.cancellation?.requested ? "requested" : "none"
  const execution = !check ? "unresolved" : check.completed && cancellation === "none" ? "completed" : "interrupted"
  return {
    turnID: turn.id, objectiveID: session.allocation.objectiveID, assignment: pin.assignment, criteria: pin.criteria,
    checker: pin.checker, base: pin.base, execution, cancellation, check: !check ? "missing" : check.pass ? "passed" : "failed",
    knownUSD, costUSD, heldUSD, settledCalls, historical, accepted: false as const,
  }
}

async function evidence(
  work: Work & { pin: Pin }, costs: Costs, proof: RepositoryProof,
  { raw, suppliedCheck, sealed }: { raw: unknown; suppliedCheck?: RepositoryCheck; sealed: boolean },
) {
  const check = await verifyCheck(work.pin, suppliedCheck === undefined ? raw : suppliedCheck)
  if (suppliedCheck !== undefined) {
    if (raw === undefined && sealed) throw denied()
    if (raw !== undefined && !identical(raw, check)) throw denied()
  }
  matchEvidence(work.pin, proof, check)
  const status = classify(work.session, check, costs, Boolean(work.turn.cancellation?.requested))
  const [checkSHA256, pinSHA256] = await Promise.all([digest(check), digest(work.pin)])
  const { assignment, criteria, base } = work.pin
  const { objectiveID, turnID } = work.session.allocation
  const { ledgerSHA256, knownUSD, costUSD, settledCalls } = costs
  const seal = {
    objectiveID, objectiveRevision: work.objectiveRevision, turnID, assignment, criteria, base, proof, passed: check.pass,
    ledgerSHA256, knownUSD, costUSD, settledCalls, checkSHA256, pinSHA256, status,
  }
  return { seal, check }
}

type Seal = Awaited<ReturnType<typeof evidence>>["seal"]

async function ledger(env: Env, session: Session) {
  return confirmedRepositoryCosts(env, session.actor, session).catch(() => { throw denied() })
}

function report(work: Work & { pin: Pin }, source: Source, costs: Costs, final: Awaited<ReturnType<typeof evidence>> & { locator?: RepositorySelection }) {
  const { objectiveRevision } = work
  const summary = project(work, costs, source.record.current.revision !== objectiveRevision, final.check)
  const { locator } = final
  const { tree, workspace, patch } = final.seal.proof
  return { ...summary, objectiveRevision, status: final.seal.status, tree, workspace, patch, ...(locator && { recordedSelection: locator }) }
}

function pending(work: Work & { pin: Pin }, source: Source, costs: Costs, checked: boolean) {
  const { objectiveRevision } = work
  const summary = project(work, costs, source.record.current.revision !== objectiveRevision)
  const status = costs.costUSD === null ? "unsettled" : !checked && work.session.stop ? "unverified" : "pending"
  return { ...summary, objectiveRevision, status, tree: null, workspace: null, patch: null }
}

export type RepositoryResult = (ReturnType<typeof report> | ReturnType<typeof pending>) & { recordedSelection?: RepositorySelection }

function verifyStored(work: Work, prior: unknown, seal: Seal) {
  if (!identical(prior, seal)) throw denied()
  if (seal.status === "verified-local" && work.turn.state !== "completed") throw denied()
  if (seal.status === "failed" && work.turn.state !== "failed") throw denied()
}

async function saveResult(txn: DurableObjectTransaction, work: Work, final: Awaited<ReturnType<typeof evidence>>,
  input: { prior: unknown; raw: unknown; selection?: RepositorySelection }) {
  const { prior, raw, selection } = input
  if (prior !== undefined) {
    verifyStored(work, prior, final.seal)
    const locator = await recordedSelection(txn, final.seal)
    if (selection && !identical(locator, selection)) throw denied()
    return locator
  }
  if (work.status !== "running") throw denied()
  const { status } = final.seal
  if (status === "verified-local" || status === "failed") await complete(txn, work, status === "failed")
  if (raw === undefined) await txn.put(checkKey, final.check)
  await txn.put(resultKey, final.seal)
  return selection ? recordSelection(txn, final.seal, selection) : undefined
}

/** Read authoritative charges outside Work. The sealed broker snapshot
 * must still match inside the transaction that acknowledges completion. */
export async function finalizeRepositoryResult(
  host: RepositoryHost,
  input: RepositoryProof,
  suppliedCheck?: RepositoryCheck,
  selection?: RepositorySelection,
): Promise<RepositoryResult> {
  const proof = parse(observation, input)
  const source = await liveSource(host)
  const snapshot = await pinned(host.storage, source)
  if (!snapshot.session.stop) throw denied()
  const costs = await ledger(host.env, snapshot.session)
  return host.storage.transaction(async txn => {
    const [work, raw, prior] = await Promise.all([pinned(txn, source), txn.get(checkKey), txn.get(resultKey)])
    if (!identical(snapshot.session, work.session)) throw denied()
    if (selection && raw === undefined && suppliedCheck === undefined) throw denied()
    if (raw === undefined && prior === undefined && suppliedCheck === undefined) return pending(work, source, costs, false)
    const final = await evidence(work, costs, proof, { raw, suppliedCheck, sealed: prior !== undefined })
    const locator = await saveResult(txn, work, final, { prior, raw, selection })
    return report(work, source, costs, { ...final, locator })
  })
}

async function complete(txn: DurableObjectTransaction, work: Work, failed: boolean) {
  const store = new ConversationStore(txn)
  await store.settleTurnRecord(work.turn.id, failed)
  const saved = await store.patch({ phase: "idle" })
  if (saved.turnID || saved.turns?.find(turn => turn.id === work.turn.id)?.state !== (failed ? "failed" : "completed")) throw denied()
}

async function inspect(host: RecoveryHost, source: Source, storage: Reader) {
  const [work, raw, saved] = await Promise.all([pinned(storage, source), storage.get(checkKey), storage.get<Seal>(resultKey)])
  const costs = await ledger(host.env, work.session)
  if (saved === undefined) {
    if (raw !== undefined) await verifyCheck(work.pin, raw)
    return pending(work, source, costs, raw !== undefined)
  }
  const final = await evidence(work, costs, parse(observation, saved.proof), { raw, sealed: true })
  verifyStored(work, saved, final.seal)
  return report(work, source, costs, { ...final, locator: await recordedSelection(storage, final.seal) })
}

/** No live branch token, model, mutable receipt or session object required. */
export async function recoverRepositoryResult(host: RecoveryHost, request: RecoveryRequest): Promise<RepositoryResult> {
  const source = await recoveryContext(host, request)
  const result = await inspect(host, source, source.storage)
  // Recheck access and the latest revision only after reading both ledgers.
  return { ...result, historical: result.objectiveRevision !== await source.confirm() }
}

/** Internal RPC host: only the conversation named by the verified approval key
 * may lend its storage, and only through the read-only recovery path. */
export async function recoverConversationRepositoryResult(
  host: { env: Env; id: DurableObjectId; storage: DurableObjectStorage },
  request: RecoveryRequest,
): Promise<RepositoryResult> {
  return recoverRepositoryResult({
    env: host.env,
    storageFor: key => {
      if (!host.env.CONVERSATION.idFromName(key).equals(host.id)) throw denied()
      return host.storage
    },
  }, request)
}
