import { grantsBackend as backend } from "../blood/api-grants"
import type { ConversationStore, ConversationState, KeyValueStorage } from "../state"
import type { ConversationTransactionStorage } from "./mutation"
import type { WorkspaceCheckIntent } from "../workspace-check"
import { parseWorkspaceRepositoryBinding, parseWorkspaceRepositoryReceipt } from "../workspace-repository"
import type { WorkspaceRepositoryBinding } from "../workspace-repository"
import { NATIVE_CHECK_WRITE_SCOPE, type NativeCheckGrantRequest } from "./requests"
import type { WorkspaceCheckTurnOwner, EmbeddedWorkspaceCheckSource } from "./workspace-check-source"
import { CHECK_UUID } from "../workspace-check-dispatch"

const CONSTANTS = backend.nativeCheckGrantConstants()
export const OPERATOR_NATIVE_CHECK_SCOPE: "workspace-test-v1" = CONSTANTS.testScope
export const OPERATOR_NATIVE_WRITE_SCOPE = NATIVE_CHECK_WRITE_SCOPE
export const nativePlan = Object.freeze(CONSTANTS.defaultArgv)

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

/** A durable pin is atomic: request and revision are either both absent or both valid. */
function validPin(grant: OperatorNativeCheckGrant): boolean {
  return (grant.requestID === undefined && grant.revisionID === undefined && grant.generation === undefined) ||
    (typeof grant.generation === "string" && typeof grant.requestID === "string" && CHECK_UUID.test(grant.requestID) &&
      typeof grant.revisionID === "string" && CHECK_UUID.test(grant.revisionID))
}

function validGrantLifetime(grant: OperatorNativeCheckGrant, now: number): boolean {
  return Number.isSafeInteger(grant.issuedAt) && Number.isSafeInteger(grant.expiresAt) &&
    grant.issuedAt >= 0 && grant.issuedAt <= now && grant.expiresAt === grant.issuedAt + CONSTANTS.lifetimeMs &&
    grant.expiresAt > now
}

function validReplayPolicy(grant: OperatorNativeCheckGrant, expected: string, now: number) {
  return grant.policy === expected && validGrantLifetime(grant, now) && validPin(grant) &&
    (grant.scope !== OPERATOR_NATIVE_CHECK_SCOPE || grant.paths === undefined)
}

type GrantDecision = { ok: true } | { ok: false; error: string }
type GrantKeyDecision = { ok: true; key: string } | { ok: false; error: string }
type PinnedRequestDecision = { ok: true; requestID: string | null } | { ok: false; error: string }
type ReserveRequestDecision = { ok: true; request: NativeCheckGrantRequest } | { ok: false; error: string }
type ReserveDecision =
  | { ok: true; replay: true }
  | { ok: true; replay: false; grant: OperatorNativeCheckGrant }
  | { ok: false; error: string }
type PinOwnerDecision = { ok: true; alreadyPinned: boolean } | { ok: false; error: string }
type RevokeTargetDecision = { ok: true; key: string } | { ok: false }
type RevokeDecision = { ok: false } | { ok: true; stamp: boolean }
interface GrantAccess {
  owner: WorkspaceCheckTurnOwner
  requestID: string
  binding: WorkspaceCheckIntent["binding"]
  action?: CheckAction
  paths?: readonly string[]
}

type CheckAction = "command" | "writeGrant" | "assertPublication" | "assertWritePublication"

function grantKey(turnID: string): string {
  return backend.nativeCheckGrantKey(turnID)
}

function throwGrantDecision(error: string): never {
  if (error === CONSTANTS.deniedError) throw new OperatorNativeCheckGrantDenied()
  throw new Error(error)
}

/** Durable authorization created only by an authenticated operator message admission. */
export class OperatorNativeCheckGrants {
  readonly writeAvailable: boolean

  constructor(private readonly options: OperatorNativeCheckGrantsOptions) {
    this.writeAvailable = options.writeAvailable === true
  }

  async hasAdmissionGrant(turnID: string, idempotencyKey: string, request: NativeCheckGrantRequest): Promise<boolean> {
    const grant = await this.options.storage.get<OperatorNativeCheckGrant>(grantKey(turnID))
    return backend.nativeCheckGrantHasAdmission({
      grant: grant ?? null, conversationID: this.options.conversationID, turnID, idempotencyKey, request,
    })
  }

  /** Return the immutable request pinned to this turn, including after revocation/expiry for lifecycle fencing. */
  async pinnedRequestID(turnID: string): Promise<string | undefined> {
    const grant = await this.options.storage.get<OperatorNativeCheckGrant>(grantKey(turnID))
    const result = backend.nativeCheckGrantPinnedRequest<PinnedRequestDecision>({
      grant: grant ?? null, conversationID: this.options.conversationID, turnID,
    })
    if (!result.ok) throw new Error(result.error)
    return result.requestID ?? undefined
  }

  /** Caller holds the admission lock and storage transaction that created this turn. */
  async reserveAdmission(turnID: string, idempotencyKey: string, requestValue: NativeCheckGrantRequest,
    scope: { store: ConversationStore; storage: KeyValueStorage } = this.options): Promise<void> {
    const precheck = backend.nativeCheckGrantReserveRequest<ReserveRequestDecision>({
      request: requestValue, writeAvailable: this.writeAvailable,
    })
    if (!precheck.ok) throw new Error(precheck.error)
    const state = await scope.store.get()
    const admission = backend.nativeCheckGrantAdmission<GrantDecision>({ state, turnID, idempotencyKey })
    if (!admission.ok) throw new Error(admission.error)
    const binding = parseWorkspaceRepositoryBinding(state.workspaceRepository)
    const key = grantKey(turnID)
    const existing = await scope.storage.get<OperatorNativeCheckGrant>(key)
    const now = this.now()
    const expectedPolicy = policy(this.options, precheck.request)
    if (existing && !validReplayPolicy(existing, expectedPolicy, now)) {
      throw new Error("Operator check grant conflict")
    }
    const decision = backend.nativeCheckGrantReserve<ReserveDecision>({
      existing: existing ?? null, conversationID: this.options.conversationID, turnID, idempotencyKey,
      binding, request: precheck.request, now,
    })
    if (!decision.ok) throw new Error(decision.error)
    if (decision.replay) return
    await scope.storage.put(key, { ...decision.grant, policy: expectedPolicy })
  }

  /** The read-only command path is deliberately unusable for a writer-scoped grant. */
  async command(owner: WorkspaceCheckTurnOwner, requestID: string, binding: WorkspaceCheckIntent["binding"]): Promise<string[]> {
    const grant = await this.authorize({ action: "command", owner, requestID, binding })
    await this.pinRequest(grant, owner, requestID, binding)
    return [...nativePlan]
  }

  /** Authorize and durably pin a writer grant to one request and immutable input revision. */
  async writeGrant(owner: WorkspaceCheckTurnOwner, requestID: string,
    binding: WorkspaceCheckIntent["binding"]): Promise<readonly string[]> {
    const grant = await this.authorize({ action: "writeGrant", owner, requestID, binding })
    const pinned = await this.pinRequest(grant, owner, requestID, binding)
    return Object.freeze([...(pinned.paths ?? [])])
  }

  async assertPublication(owner: WorkspaceCheckTurnOwner, requestID: string,
    binding: WorkspaceCheckIntent["binding"]): Promise<void> {
    const grant = await this.authorize({ action: "assertPublication", owner, requestID, binding })
    await this.assertCurrentOwner(grant, owner, binding)
  }

  async assertWritePublication(owner: WorkspaceCheckTurnOwner, requestID: string,
    binding: WorkspaceCheckIntent["binding"], paths: readonly string[]): Promise<void> {
    const grant = await this.authorize({ action: "assertWritePublication", owner, requestID, binding, paths })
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
    const target = backend.nativeCheckGrantRevokeTarget<RevokeTargetDecision>({ turnID })
    if (!target.ok) return false
    const revoked = await this.options.storage.transaction(async tx => {
      const grant = await tx.get<OperatorNativeCheckGrant>(target.key)
      const decision = backend.nativeCheckGrantRevoke<RevokeDecision>({
        grant: grant ?? null, conversationID: this.options.conversationID,
      })
      if (!decision.ok) return false
      if (decision.stamp && grant) await tx.put(target.key, { ...grant, revokedAt: this.now() })
      return true
    })
    if (revoked) this.revocations.dispatchEvent(new Event(turnID))
    return revoked
  }

  private async loadAndAssert(owner: WorkspaceCheckTurnOwner, requestID: string, binding: WorkspaceCheckIntent["binding"]) {
    const grant = await this.options.storage.get<OperatorNativeCheckGrant>(grantKey(owner.turnID))
    return this.assertGrant(grant, { owner, requestID, binding })
  }

  private assertGrant(grant: OperatorNativeCheckGrant | undefined, access: GrantAccess) {
    const { owner, requestID, binding, action, paths } = access
    const now = grant === undefined ? 0 : this.now()
    const input = { grant: grant ?? null, conversationID: this.options.conversationID, owner, binding, requestID, now }
    const decision = action ? backend.nativeCheckGrantAssertAction<GrantDecision>({ ...input, action, paths })
      : backend.nativeCheckGrantAssert<GrantDecision>(input)
    if (!decision.ok) throwGrantDecision(decision.error)
    if (!grant || !validGrantLifetime(grant, now) || !validPin(grant)) throw new OperatorNativeCheckGrantDenied()
    const request = grant.paths ? { scope: OPERATOR_NATIVE_WRITE_SCOPE, paths: grant.paths } as const : OPERATOR_NATIVE_CHECK_SCOPE
    if (grant.policy !== policy(this.options, request)) throw new OperatorNativeCheckGrantDenied()
    return grant
  }

  private async authorize(input: GrantAccess & { action: CheckAction }): Promise<OperatorNativeCheckGrant> {
    const { action, owner, requestID } = input
    const precheck = backend.nativeCheckGrantAccessPrecheck<GrantKeyDecision>({
      action, writeAvailable: this.writeAvailable, requestID, turnID: owner.turnID,
    })
    if (!precheck.ok) throwGrantDecision(precheck.error)
    const grant = await this.options.storage.get<OperatorNativeCheckGrant>(precheck.key)
    return this.assertGrant(grant, input)
  }

  private async pinRequest(grant: OperatorNativeCheckGrant, owner: WorkspaceCheckTurnOwner, requestID: string,
    binding: WorkspaceCheckIntent["binding"]): Promise<OperatorNativeCheckGrant> {
    await this.options.checks.assertTurnOwner(owner, binding)
    const state = await this.options.store.get()
    const currentBinding = parseWorkspaceRepositoryReceipt(state.workspaceRepository)
    const ownership = backend.nativeCheckGrantPinOwner<PinOwnerDecision>({
      grant, currentBinding, binding, state, owner,
    })
    if (!ownership.ok) throw new Error(ownership.error)
    const active = generation(state, this.options)
    if (ownership.alreadyPinned) {
      if (grant.generation !== active) throw new OperatorNativeCheckGrantDenied()
      return grant
    }
    const head = await this.options.source.head(binding)
    const source = backend.nativeCheckGrantSourceCheck<GrantDecision>({
      headRevisionID: head.revisionID, ownerRevisionID: owner.revisionID,
    })
    if (!source.ok) throw new Error(source.error)
    const pinned: OperatorNativeCheckGrant = { ...grant, generation: active, binding: currentBinding, requestID, revisionID: owner.revisionID }
    const key = grantKey(owner.turnID)
    await this.options.storage.transaction(async tx => {
      const current = await tx.get<OperatorNativeCheckGrant>(key)
      this.assertGrant(current, { owner, requestID, binding })
      if (current?.requestID && current.generation !== active) throw new OperatorNativeCheckGrantDenied()
      const reusable = backend.nativeCheckGrantPinReusable<GrantDecision>({
        current: current ?? null, prior: grant, requestID, owner,
      })
      if (!reusable.ok) throw new Error(reusable.error)
      await tx.put(key, pinned)
    })
    return pinned
  }

  private async assertCurrentOwner(grant: OperatorNativeCheckGrant, owner: WorkspaceCheckTurnOwner,
    binding: WorkspaceCheckIntent["binding"]): Promise<void> {
    await this.options.checks.assertTurnOwner(owner, binding)
    const state = await this.options.store.get()
    if (grant.generation !== generation(state, this.options)) throw new OperatorNativeCheckGrantDenied()
    const decision = backend.nativeCheckGrantCurrentOwner<GrantDecision>({ state, grant, owner })
    if (!decision.ok) throw new Error(decision.error)
  }

  private now(): number { return (this.options.now ?? Date.now)() }
}
