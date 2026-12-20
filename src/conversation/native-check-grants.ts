import type { ConversationStore, ConversationState, KeyValueStorage } from "../state"
import type { ConversationTransactionStorage } from "./mutation"
import type { TurnRecord } from "../turns"
import type { WorkspaceCheckIntent } from "../workspace-check"
import { parseWorkspaceRepositoryBinding, parseWorkspaceRepositoryReceipt, sameWorkspaceRepositorySelection } from "../workspace-repository"
import type { WorkspaceRepositoryBinding } from "../workspace-repository"
import { parseNativeCheckGrant, NATIVE_CHECK_WRITE_SCOPE, type NativeCheckGrantRequest } from "./requests"
import type { WorkspaceCheckTurnOwner, EmbeddedWorkspaceCheckSource } from "./workspace-check-source"

export const OPERATOR_NATIVE_CHECK_SCOPE = "workspace-test-v1" as const
export const OPERATOR_NATIVE_WRITE_SCOPE = NATIVE_CHECK_WRITE_SCOPE
const GRANT_PREFIX = "operatorNativeCheckGrant:"
const GRANT_LIFETIME_MS = 30 * 60_000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const TURN_ID = /^turn_[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

type GrantPaths = { scope: typeof OPERATOR_NATIVE_WRITE_SCOPE; paths: string[] } | { scope: typeof OPERATOR_NATIVE_CHECK_SCOPE; paths?: never }

export class OperatorNativeCheckGrantDenied extends Error {
  constructor() { super("Operator check grant unavailable") }
}

export type OperatorNativeCheckGrant = GrantPaths & {
  schemaVersion: 1
  policy: string
  generation?: string
  conversationID: string
  turnID: string
  idempotencyKey: string
  /** Pending selection is allowed only until first use resolves the real bound receipt. */
  binding: WorkspaceRepositoryBinding
  issuedAt: number
  expiresAt: number
  revokedAt?: number
  requestID?: string
  revisionID?: string
}

export interface OperatorNativeCheckGrantsOptions {
  conversationID: string
  storage: ConversationTransactionStorage
  store: ConversationStore
  checks: { assertTurnOwner(owner: WorkspaceCheckTurnOwner, expectedBinding?: WorkspaceCheckIntent["binding"]): Promise<void> }
  source: EmbeddedWorkspaceCheckSource
  writeAvailable?: boolean
  config?: () => import("./workspace-check-dispatcher").NativeCollectorConfig
  generation?: () => string | undefined
  now?: () => number
}

export const nativePlan = Object.freeze(["bun", "test"])

// Bind only the server-selected, non-secret collector identity. These tools
// never accept an environment or a credential grant from the caller.
function policy(options: OperatorNativeCheckGrantsOptions, request: NativeCheckGrantRequest) {
  const config = options.config?.()
  const paths = typeof request === "string" ? [] : [...request.paths].sort()
  return JSON.stringify({ argv: nativePlan, paths, secretScope: "none", target: config ?? null })
}

function generation(state: ConversationState, options: OperatorNativeCheckGrantsOptions) {
  const dispatched = state.turns?.find(turn => turn.id === state.turnID)?.runtimeGeneration
  const current = options.generation?.()
  if (current && dispatched && current !== dispatched) throw new OperatorNativeCheckGrantDenied()
  // Embedded sessions need not have a container. Bind the durable dispatch
  // and both generation sources separately; losing either is a change too.
  return JSON.stringify([state.sessionID, state.budgetReservation?.reservationID, dispatched, current])
}

function grantKey(turnID: string): string { return `${GRANT_PREFIX}${turnID}` }

function sameSelection(left: WorkspaceRepositoryBinding, right: WorkspaceRepositoryBinding): boolean {
  return left.bindingID === right.bindingID && sameWorkspaceRepositorySelection(left, right)
}

function sameBinding(left: WorkspaceRepositoryBinding, right: WorkspaceRepositoryBinding): boolean {
  return sameSelection(left, right) && left.status === "bound" && right.status === "bound" && left.baseCommit === right.baseCommit
}

function sameAdmissionBinding(left: WorkspaceRepositoryBinding, right: WorkspaceRepositoryBinding): boolean {
  return sameSelection(left, right) && (left.status === "pending" || right.status === "pending" || left.baseCommit === right.baseCommit)
}

function sameGrantRequest(grant: OperatorNativeCheckGrant, requested: NativeCheckGrantRequest): boolean {
  if (typeof requested === "string") return grant.scope === OPERATOR_NATIVE_CHECK_SCOPE
  return grant.scope === OPERATOR_NATIVE_WRITE_SCOPE && JSON.stringify(grant.paths) === JSON.stringify([...requested.paths].sort())
}

function validStoredGrantPaths(grant: OperatorNativeCheckGrant): boolean {
  if (grant.scope === OPERATOR_NATIVE_CHECK_SCOPE) return grant.paths === undefined
  if (grant.scope !== OPERATOR_NATIVE_WRITE_SCOPE) return false
  const parsed = parseNativeCheckGrant({ scope: grant.scope, paths: grant.paths })
  return typeof parsed === "object" && parsed !== null && JSON.stringify(parsed.paths) === JSON.stringify(grant.paths)
}

function validAdmissionIdentity(turnID: string, key: string): boolean {
  return TURN_ID.test(turnID) && /^[A-Za-z0-9:_-]{1,128}$/.test(key)
}

function unstartedAccepted(turn: TurnRecord | undefined): boolean {
  return Boolean(turn && turn.state === "accepted" && !turn.sessionID && !turn.reservationID)
}

function idleWithoutHold(state: ConversationState): boolean {
  return !state.budgetReservation && !state.queue?.length && (state.phase === undefined || state.phase === "idle")
}

function validAdmissionState(state: ConversationState, turnID: string): boolean {
  const turn = state.turns?.find(item => item.id === turnID)
  return state.turnID === turnID && unstartedAccepted(turn) && idleWithoutHold(state)
}

function admissionKeyMatches(state: ConversationState, turnID: string, key: string): boolean {
  return state.turnKeys?.[key]?.turnID === turnID
}

function validAdmission(state: ConversationState, turnID: string, key: string): boolean {
  return validAdmissionIdentity(turnID, key) && validAdmissionState(state, turnID) && admissionKeyMatches(state, turnID, key)
}

function activeTurnMatches(state: ConversationState, owner: WorkspaceCheckTurnOwner): boolean {
  return state.turnID === owner.turnID && state.sessionID === owner.sessionID && state.phase === "running"
}

function activeReservationMatches(state: ConversationState, owner: WorkspaceCheckTurnOwner): boolean {
  return state.budgetReservation?.reservationID === owner.operationID && state.budgetReservation.dispatched === true
}

function turnMatches(state: ConversationState, owner: WorkspaceCheckTurnOwner): boolean {
  const turn = state.turns?.find(item => item.id === owner.turnID)
  return Boolean(turn && turn.sessionID === owner.sessionID && turn.reservationID === owner.operationID &&
    (turn.state === "dispatched" || turn.state === "running") && !turn.cancellation?.requested)
}

function currentAdmissionMatches(state: ConversationState, grant: OperatorNativeCheckGrant, owner: WorkspaceCheckTurnOwner): boolean {
  if (!activeTurnMatches(state, owner) || !activeReservationMatches(state, owner)) return false
  return turnMatches(state, owner) && state.turnKeys?.[grant.idempotencyKey]?.turnID === owner.turnID
}

interface AdmissionGrantIdentity {
  conversationID: string
  turnID: string
  idempotencyKey: string
  binding: WorkspaceRepositoryBinding
  request: NativeCheckGrantRequest
  now: number
}

function isReplayGrant(existing: OperatorNativeCheckGrant, expected: AdmissionGrantIdentity): boolean {
  return existing.schemaVersion === 1 && validStoredGrantPaths(existing) && validGrantLifetime(existing, expected.now) &&
    validPin(existing) && existing.conversationID === expected.conversationID &&
    existing.turnID === expected.turnID && existing.idempotencyKey === expected.idempotencyKey &&
    sameGrantRequest(existing, expected.request) && sameAdmissionBinding(existing.binding, expected.binding) &&
    existing.revokedAt === undefined
}

interface ActiveGrantIdentity {
  conversationID: string
  owner: WorkspaceCheckTurnOwner
  binding: WorkspaceCheckIntent["binding"]
  now: number
}

function validGrantCore(grant: OperatorNativeCheckGrant, expected: ActiveGrantIdentity): boolean {
  return grant.schemaVersion === 1 && validStoredGrantPaths(grant) && validGrantLifetime(grant, expected.now) && validPin(grant) &&
    grant.conversationID === expected.conversationID &&
    grant.turnID === expected.owner.turnID && grant.revokedAt === undefined &&
    sameAdmissionBinding(grant.binding, expected.binding)
}

/** A durable pin is atomic: request and revision are either both absent or both valid. */
function validPin(grant: OperatorNativeCheckGrant): boolean {
  return (grant.requestID === undefined && grant.revisionID === undefined && grant.generation === undefined) ||
    (typeof grant.generation === "string" && typeof grant.requestID === "string" && UUID.test(grant.requestID) &&
      typeof grant.revisionID === "string" && UUID.test(grant.revisionID))
}

function validGrantLifetime(grant: OperatorNativeCheckGrant, now: number): boolean {
  return Number.isSafeInteger(grant.issuedAt) && Number.isSafeInteger(grant.expiresAt) &&
    grant.issuedAt >= 0 && grant.issuedAt <= now && grant.expiresAt === grant.issuedAt + GRANT_LIFETIME_MS &&
    grant.expiresAt > now
}

function validGrantUse(grant: OperatorNativeCheckGrant, owner: WorkspaceCheckTurnOwner, requestID: string): boolean {
  return (!grant.requestID || grant.requestID === requestID) && (!grant.revisionID || grant.revisionID === owner.revisionID)
}

/** Durable authorization created only by an authenticated operator message admission. */
export class OperatorNativeCheckGrants {
  readonly writeAvailable: boolean

  constructor(private readonly options: OperatorNativeCheckGrantsOptions) {
    this.writeAvailable = options.writeAvailable === true
  }

  async hasAdmissionGrant(turnID: string, idempotencyKey: string, request: NativeCheckGrantRequest): Promise<boolean> {
    const grant = await this.options.storage.get<OperatorNativeCheckGrant>(grantKey(turnID))
    return Boolean(grant && grant.schemaVersion === 1 && validStoredGrantPaths(grant) && grant.conversationID === this.options.conversationID &&
      grant.turnID === turnID && grant.idempotencyKey === idempotencyKey && sameGrantRequest(grant, request))
  }

  /** Return the immutable request pinned to this turn, including after revocation/expiry for lifecycle fencing. */
  async pinnedRequestID(turnID: string): Promise<string | undefined> {
    const grant = await this.options.storage.get<OperatorNativeCheckGrant>(grantKey(turnID))
    if (!grant) return undefined
    if (grant.schemaVersion !== 1 || grant.conversationID !== this.options.conversationID || grant.turnID !== turnID ||
      !validStoredGrantPaths(grant)) throw new Error("Native writer grant state is malformed")
    if (grant.requestID === undefined) return undefined
    if (!UUID.test(grant.requestID) || !UUID.test(grant.revisionID ?? "")) throw new Error("Native writer grant pin is malformed")
    return grant.requestID
  }

  /** Caller holds the admission lock and storage transaction that created this turn. */
  async reserveAdmission(turnID: string, idempotencyKey: string, requestValue: NativeCheckGrantRequest,
    scope: { store: ConversationStore; storage: KeyValueStorage } = this.options): Promise<void> {
    const request = parseNativeCheckGrant(requestValue)
    if (!request || (typeof request !== "string" && !this.writeAvailable)) throw new Error("Operator check grant admission conflict")
    const state = await scope.store.get()
    if (!validAdmission(state, turnID, idempotencyKey)) throw new Error("Operator check grant admission conflict")
    const binding = parseWorkspaceRepositoryBinding(state.workspaceRepository)
    const key = grantKey(turnID)
    const existing = await scope.storage.get<OperatorNativeCheckGrant>(key)
    if (existing) {
      if (existing.policy === policy(this.options, request) && isReplayGrant(existing, { conversationID: this.options.conversationID, turnID, idempotencyKey,
        binding, request, now: this.now() })) return
      throw new Error("Operator check grant conflict")
    }
    const issuedAt = this.now()
    const grant: OperatorNativeCheckGrant = {
      schemaVersion: 1, policy: policy(this.options, request), ...requestFields(request), conversationID: this.options.conversationID,
      turnID, idempotencyKey, binding, issuedAt, expiresAt: issuedAt + GRANT_LIFETIME_MS,
    }
    await scope.storage.put(key, grant)
  }

  /** The read-only command path is deliberately unusable for a writer-scoped grant. */
  async command(owner: WorkspaceCheckTurnOwner, requestID: string, binding: WorkspaceCheckIntent["binding"]): Promise<string[]> {
    const grant = await this.loadAndAssert(owner, requestID, binding)
    if (grant.scope !== OPERATOR_NATIVE_CHECK_SCOPE) throw new OperatorNativeCheckGrantDenied()
    await this.pinRequest(grant, owner, requestID, binding)
    return [...nativePlan]
  }

  /** Authorize and durably pin a writer grant to one request and immutable input revision. */
  async writeGrant(owner: WorkspaceCheckTurnOwner, requestID: string,
    binding: WorkspaceCheckIntent["binding"]): Promise<readonly string[]> {
    if (!this.writeAvailable) throw new OperatorNativeCheckGrantDenied()
    const grant = await this.loadAndAssert(owner, requestID, binding)
    if (grant.scope !== OPERATOR_NATIVE_WRITE_SCOPE) throw new OperatorNativeCheckGrantDenied()
    const pinned = await this.pinRequest(grant, owner, requestID, binding)
    return Object.freeze([...(pinned.paths ?? [])])
  }

  async assertPublication(owner: WorkspaceCheckTurnOwner, requestID: string,
    binding: WorkspaceCheckIntent["binding"]): Promise<void> {
    const grant = await this.loadAndAssert(owner, requestID, binding)
    if (grant.scope !== OPERATOR_NATIVE_CHECK_SCOPE || grant.requestID !== requestID || grant.revisionID !== owner.revisionID) {
      throw new OperatorNativeCheckGrantDenied()
    }
    await this.assertCurrentOwner(grant, owner, binding)
  }

  async assertWritePublication(owner: WorkspaceCheckTurnOwner, requestID: string,
    binding: WorkspaceCheckIntent["binding"], paths: readonly string[]): Promise<void> {
    if (!this.writeAvailable) throw new OperatorNativeCheckGrantDenied()
    const grant = await this.loadAndAssert(owner, requestID, binding)
    const supplied = parseNativeCheckGrant({ scope: OPERATOR_NATIVE_WRITE_SCOPE, paths })
    if (grant.scope !== OPERATOR_NATIVE_WRITE_SCOPE || !supplied || typeof supplied === "string" ||
      JSON.stringify(grant.paths) !== JSON.stringify(supplied.paths) || grant.requestID !== requestID ||
      grant.revisionID !== owner.revisionID) throw new OperatorNativeCheckGrantDenied()
    await this.assertCurrentOwner(grant, owner, binding)
  }

  private readonly revocations = new EventTarget()

  /** Stop local waits on revocation/expiry. Recheck durable authority on both
   * sides of the wake; a signal is never a substitute for the stored grant. */
  async whileGranted<T>(owner: WorkspaceCheckTurnOwner, requestID: string, operation: (signal: AbortSignal) => Promise<T>) {
    const { turnID } = owner
    const controller = new AbortController()
    const stop = () => controller.abort(new OperatorNativeCheckGrantDenied())
    this.revocations.addEventListener(turnID, stop)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const grant = await this.assertWaiting(owner, requestID)
      controller.signal.throwIfAborted()
      timer = setTimeout(stop, grant.expiresAt - this.now())
      const result = await operation(controller.signal)
      controller.signal.throwIfAborted()
      await this.assertWaiting(owner, requestID)
      return result
    } finally {
      clearTimeout(timer)
      this.revocations.removeEventListener(turnID, stop)
    }
  }

  private async assertWaiting(owner: WorkspaceCheckTurnOwner, requestID: string) {
    const binding = parseWorkspaceRepositoryReceipt((await this.options.store.get()).workspaceRepository)
    const grant = await this.loadAndAssert(owner, requestID, binding)
    if (grant.requestID !== requestID) throw new OperatorNativeCheckGrantDenied()
    await this.assertCurrentOwner(grant, owner, binding)
    return grant
  }

  async revoke(turnID: string): Promise<boolean> {
    if (!TURN_ID.test(turnID)) return false
    const revoked = await this.options.storage.transaction(async tx => {
      const key = grantKey(turnID)
      const grant = await tx.get<OperatorNativeCheckGrant>(key)
      if (!grant || grant.conversationID !== this.options.conversationID) return false
      if (grant.revokedAt === undefined) await tx.put(key, { ...grant, revokedAt: this.now() })
      return true
    })
    if (revoked) this.revocations.dispatchEvent(new Event(turnID))
    return revoked
  }

  private async loadAndAssert(owner: WorkspaceCheckTurnOwner, requestID: string,
    binding: WorkspaceCheckIntent["binding"]): Promise<OperatorNativeCheckGrant> {
    if (!UUID.test(requestID)) throw new Error("Invalid operator check request")
    const grant = await this.options.storage.get<OperatorNativeCheckGrant>(grantKey(owner.turnID))
    this.assertGrant(grant, owner, requestID, binding)
    return grant
  }

  private async pinRequest(grant: OperatorNativeCheckGrant, owner: WorkspaceCheckTurnOwner, requestID: string,
    binding: WorkspaceCheckIntent["binding"]): Promise<OperatorNativeCheckGrant> {
    await this.options.checks.assertTurnOwner(owner, binding)
    const state = await this.options.store.get()
    const currentBinding = parseWorkspaceRepositoryReceipt(state.workspaceRepository)
    if (!sameBinding(currentBinding, binding) || !sameSelection(grant.binding, currentBinding) ||
      !currentAdmissionMatches(state, grant, owner)) throw new Error("Operator check grant owner conflict")
    const active = generation(state, this.options)
    if (grant.requestID) {
      if (grant.generation !== active) throw new OperatorNativeCheckGrantDenied()
      return grant
    }
    const head = await this.options.source.head(binding)
    if (head.revisionID !== owner.revisionID) throw new Error("Operator check grant source changed")
    const pinned = { ...grant, generation: active, binding: currentBinding, requestID, revisionID: owner.revisionID }
    const key = grantKey(owner.turnID)
    await this.options.storage.transaction(async tx => {
      const current = await tx.get<OperatorNativeCheckGrant>(key)
      this.assertGrant(current, owner, requestID, binding)
      if (!current || (current.requestID && current.generation !== active) || current.scope !== grant.scope || !sameGrantPaths(current, grant) ||
        (current.requestID && (current.requestID !== requestID || current.revisionID !== owner.revisionID))) {
        throw new Error("Operator check grant already used")
      }
      await tx.put(key, pinned)
    })
    return pinned
  }

  private async assertCurrentOwner(grant: OperatorNativeCheckGrant, owner: WorkspaceCheckTurnOwner,
    binding: WorkspaceCheckIntent["binding"]): Promise<void> {
    await this.options.checks.assertTurnOwner(owner, binding)
    const state = await this.options.store.get()
    if (grant.generation !== generation(state, this.options)) throw new OperatorNativeCheckGrantDenied()
    if (!currentAdmissionMatches(state, grant, owner)) throw new Error("Operator check publication authority conflict")
  }

  private assertGrant(grant: OperatorNativeCheckGrant | undefined, owner: WorkspaceCheckTurnOwner,
    requestID: string, binding: WorkspaceCheckIntent["binding"]): asserts grant is OperatorNativeCheckGrant {
    if (!grant || !validGrantCore(grant, { conversationID: this.options.conversationID, owner, binding, now: this.now() }) ||
      !validGrantUse(grant, owner, requestID) || grant.policy !== policy(this.options, grant.paths ? { scope: OPERATOR_NATIVE_WRITE_SCOPE, paths: grant.paths } : OPERATOR_NATIVE_CHECK_SCOPE)) throw new OperatorNativeCheckGrantDenied()
  }

  private now(): number { return (this.options.now ?? Date.now)() }
}

function requestFields(request: NativeCheckGrantRequest): GrantPaths {
  return typeof request === "string" ? { scope: OPERATOR_NATIVE_CHECK_SCOPE } :
    { scope: OPERATOR_NATIVE_WRITE_SCOPE, paths: [...request.paths] }
}

function sameGrantPaths(left: OperatorNativeCheckGrant, right: OperatorNativeCheckGrant): boolean {
  return left.scope === right.scope && (left.scope === OPERATOR_NATIVE_CHECK_SCOPE ||
    right.scope === OPERATOR_NATIVE_WRITE_SCOPE && JSON.stringify(left.paths) === JSON.stringify(right.paths))
}
