import { backend } from "../blood/backend"
import type { ConversationStore, KeyValueStorage } from "../state"
import type { ConversationTransactionStorage } from "./mutation"
import type { WorkspaceCheckIntent } from "../workspace-check"
import { parseWorkspaceRepositoryBinding, parseWorkspaceRepositoryReceipt } from "../workspace-repository"
import type { WorkspaceRepositoryBinding } from "../workspace-repository"
import { NATIVE_CHECK_WRITE_SCOPE, type NativeCheckGrantRequest } from "./requests"
import type { WorkspaceCheckTurnOwner, EmbeddedWorkspaceCheckSource } from "./workspace-checks"
import type { ConversationWorkspaceChecks } from "./workspace-checks"

const CONSTANTS = backend.nativeCheckGrantConstants()
export const OPERATOR_NATIVE_CHECK_SCOPE: "workspace-test-v1" = CONSTANTS.testScope
export const OPERATOR_NATIVE_WRITE_SCOPE = NATIVE_CHECK_WRITE_SCOPE
const COMMAND_ARGV = CONSTANTS.defaultArgv

type GrantPaths = { scope: typeof OPERATOR_NATIVE_WRITE_SCOPE; paths: string[] } | { scope: typeof OPERATOR_NATIVE_CHECK_SCOPE; paths?: never }

export class OperatorNativeCheckGrantDenied extends Error {
  constructor() { super("Operator check grant unavailable") }
}

export type OperatorNativeCheckGrant = GrantPaths & {
  schemaVersion: 1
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
  checks: Pick<ConversationWorkspaceChecks, "assertTurnOwner">
  source: EmbeddedWorkspaceCheckSource
  writeAvailable?: boolean
  now?: () => number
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
    const decision = backend.nativeCheckGrantReserve<ReserveDecision>({
      existing: existing ?? null, conversationID: this.options.conversationID, turnID, idempotencyKey,
      binding, request: precheck.request, now: this.now(),
    })
    if (!decision.ok) throw new Error(decision.error)
    if (decision.replay) return
    await scope.storage.put(key, decision.grant)
  }

  /** The read-only command path is deliberately unusable for a writer-scoped grant. */
  async command(owner: WorkspaceCheckTurnOwner, requestID: string, binding: WorkspaceCheckIntent["binding"]): Promise<string[]> {
    const grant = await this.authorize({ action: "command", owner, requestID, binding })
    await this.pinRequest(grant, owner, requestID, binding)
    return [...COMMAND_ARGV]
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

  async revoke(turnID: string): Promise<boolean> {
    const target = backend.nativeCheckGrantRevokeTarget<RevokeTargetDecision>({ turnID })
    if (!target.ok) return false
    return this.options.storage.transaction(async tx => {
      const grant = await tx.get<OperatorNativeCheckGrant>(target.key)
      const decision = backend.nativeCheckGrantRevoke<RevokeDecision>({
        grant: grant ?? null, conversationID: this.options.conversationID,
      })
      if (!decision.ok) return false
      if (decision.stamp && grant) await tx.put(target.key, { ...grant, revokedAt: this.now() })
      return true
    })
  }

  private async authorize(input: {
    action: CheckAction
    owner: WorkspaceCheckTurnOwner
    requestID: string
    binding: WorkspaceCheckIntent["binding"]
    paths?: readonly string[]
  }): Promise<OperatorNativeCheckGrant> {
    const { action, owner, requestID, binding, paths } = input
    const precheck = backend.nativeCheckGrantAccessPrecheck<GrantKeyDecision>({
      action, writeAvailable: this.writeAvailable, requestID, turnID: owner.turnID,
    })
    if (!precheck.ok) throwGrantDecision(precheck.error)
    const grant = await this.options.storage.get<OperatorNativeCheckGrant>(precheck.key)
    const decision = backend.nativeCheckGrantAssertAction<GrantDecision>({
      action, grant: grant ?? null, conversationID: this.options.conversationID, owner, binding,
      requestID, paths, now: grant === undefined ? 0 : this.now(),
    })
    if (!decision.ok) throwGrantDecision(decision.error)
    return grant as OperatorNativeCheckGrant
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
    if (ownership.alreadyPinned) return grant
    const head = await this.options.source.head(binding)
    const source = backend.nativeCheckGrantSourceCheck<GrantDecision>({
      headRevisionID: head.revisionID, ownerRevisionID: owner.revisionID,
    })
    if (!source.ok) throw new Error(source.error)
    const pinned: OperatorNativeCheckGrant = { ...grant, binding: currentBinding, requestID, revisionID: owner.revisionID }
    const key = grantKey(owner.turnID)
    await this.options.storage.transaction(async tx => {
      const current = await tx.get<OperatorNativeCheckGrant>(key)
      const assert = backend.nativeCheckGrantAssert<GrantDecision>({
        grant: current ?? null, conversationID: this.options.conversationID, owner, binding, requestID,
        now: current === undefined ? 0 : this.now(),
      })
      if (!assert.ok) throwGrantDecision(assert.error)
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
    const decision = backend.nativeCheckGrantCurrentOwner<GrantDecision>({ state, grant, owner })
    if (!decision.ok) throw new Error(decision.error)
  }

  private now(): number { return (this.options.now ?? Date.now)() }
}
