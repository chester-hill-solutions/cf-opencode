// Declarations for the synthetic PORT-3-FENCING-REFERENCE fixture. No production claim.
export const FENCING_REFERENCE_LABEL: string
export const FENCING_SCHEMA_VERSION: 1

export type FencingErrorCode =
  | "FENCING_STALE_FENCE"
  | "FENCING_PRECONDITION"
  | "FENCING_EFFECT_CONFLICT"
  | "FENCING_FLOOR"
  | "FENCING_NO_BLIND_RESEND"
  | "FENCING_SETTINGS_ROUTE"
  | "FENCING_GENERATION_EXHAUSTED"

export class FencingRefusalError extends Error {
  readonly code: FencingErrorCode
  constructor(code: FencingErrorCode, message: string)
}

export class StaleFenceError extends FencingRefusalError {
  constructor(message?: string)
}

export class FencingPreconditionError extends FencingRefusalError {
  constructor(message?: string)
}

export class EffectConflictError extends FencingRefusalError {
  constructor(message?: string)
}

export class FencingFloorError extends FencingRefusalError {
  constructor(message?: string)
}

export class NoBlindResendError extends FencingRefusalError {
  constructor(message?: string)
}

export interface FencingFenceToken {
  scope: string
  generation: number
  ownerNonce: string
}

export interface FencingOwnerRecord {
  schemaVersion: 1
  scope: string
  generation: number
  ownerNonce: string
  state: "active" | "retired"
  previousOwnerDigest: string | null
  allocatedAt: number
}

export type FencingEffectState = "intent" | "dispatched" | "committed" | "unknown" | "failed"

export interface FencingEffectRecord {
  schemaVersion: 1
  scope: string
  kind: string
  operationID: string
  request: unknown
  requestDigest: string
  idempotencyKey: string
  adapterTarget: string
  lookup: unknown
  fence: FencingFenceToken
  state: FencingEffectState
  createdAt: number
  updatedAt: number
  dispatchedAt?: number
  completedAt?: number
  failedAt?: number
  result?: unknown
  resultDigest?: string
  evidence?: unknown
  failure?: unknown
  failureDigest?: string
  unknownReason?: string
  reconciledBy?: FencingFenceToken
}

export interface FencingWakeRecord {
  schemaVersion: 1
  scope: string
  operationID: string
  status: "pending" | "unknown" | "settled" | "failed"
  fence: FencingFenceToken
  updatedAt: number
}

export interface FencingConversationStateRecord {
  schemaVersion: 1
  scope: string
  state: Record<string, unknown>
  fence: FencingFenceToken
  updatedAt: number
}

export interface FencingEffectIdentity {
  kind: string
  operationID: string
}

export interface FencingEffectIntentInput extends FencingEffectIdentity {
  request?: unknown
  adapterTarget?: string
  idempotencyKey?: string
  lookup?: unknown
}

export interface FencingOperationEffectInput extends Omit<FencingEffectIntentInput, "operationID"> {
  operationID?: string
}

export interface FencingReadTransaction {
  get<T = unknown>(key: string): Promise<T | undefined>
  list<T = unknown>(options?: { prefix?: string; limit?: number }): Promise<Map<string, T>>
}

export interface FencingTransaction extends FencingReadTransaction {
  put(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<boolean>
}

export interface SettingsTransactionView {
  get<T = unknown>(key: string): Promise<T | undefined>
  list<T = unknown>(options?: { prefix?: string; limit?: number }): Promise<Map<string, T>>
  put(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<boolean>
}

export interface FencingCommitContext {
  owner: FencingOwnerRecord
  scope: string
}

export interface FencingCommitOptions {
  precondition?: (transaction: FencingTransaction, context: FencingCommitContext) => Promise<boolean | void> | boolean | void
}

export interface FencingCompletion {
  result?: unknown
  evidence?: unknown
}

export interface FencingOperationEffectResult {
  effect: FencingEffectRecord
  changed: boolean
}

export interface FencingOperationReceipt {
  label: string
  operationID: string
  conversationID: string
  date: string | null
  settled: boolean
  effects: Array<{
    kind: string
    operationID: string
    state: FencingEffectState
    result: unknown
    resultDigest: string | null
    fence: FencingFenceToken
    reconciledBy?: FencingFenceToken
  }>
  retirement: unknown
}

export interface FencingAdapterCapabilities {
  idempotentReadback: boolean
  provesNotStarted: boolean
}

export interface FencingAdapterOutcome {
  result: unknown
  evidence?: unknown
}

export interface FencingReadbackObservation {
  status: "committed" | "not-found" | "unknown"
  result?: unknown
  evidence?: unknown
  reason?: string
  requestDigest?: string
}

export interface FencingEffectAdapter {
  readonly kind: string
  readonly capabilities: FencingAdapterCapabilities
  dispatch(fence: FencingFenceToken, effect: FencingEffectRecord, payload: unknown): Promise<FencingAdapterOutcome>
  readback(effect: FencingEffectRecord): Promise<FencingReadbackObservation>
}

export interface FencingAuthority {
  readonly scope: string
  readonly label: string
  readonly schemaVersion: 1
  claimOwner(input: {
    expectedGeneration: number
    ownerNonce: string
    expectedMinimumGeneration?: number
    now?: number
  }): Promise<FencingOwnerRecord>
  readOwner(): Promise<FencingOwnerRecord | null>
  assertFence(fence: FencingFenceToken): Promise<FencingFenceToken>
  commit<T>(
    fence: FencingFenceToken,
    callback: (transaction: FencingTransaction, context: FencingCommitContext) => Promise<T> | T,
    options?: FencingCommitOptions,
  ): Promise<T>
  transaction<T>(
    fence: FencingFenceToken,
    callback: (transaction: FencingTransaction, context: FencingCommitContext) => Promise<T> | T,
    options?: FencingCommitOptions,
  ): Promise<T>
  read<T>(callback: (transaction: FencingReadTransaction) => Promise<T> | T): Promise<T>
  intentEffect(
    fence: FencingFenceToken,
    input: FencingEffectIntentInput,
    options?: FencingCommitOptions & { now?: number },
  ): Promise<FencingOperationEffectResult>
  markDispatched(
    fence: FencingFenceToken,
    identity: FencingEffectIdentity,
    options?: FencingCommitOptions & { now?: number },
  ): Promise<{ effect: FencingEffectRecord; changed: boolean; dispatched: boolean }>
  completeEffect(
    fence: FencingFenceToken,
    identity: FencingEffectIdentity,
    completion: FencingCompletion,
    options?: FencingCommitOptions & {
      now?: number
      finalize?: (transaction: FencingTransaction, context: FencingCommitContext & {
        result: FencingOperationEffectResult
      }) => Promise<void> | void
    },
  ): Promise<FencingOperationEffectResult>
  recordFailedEffect(
    fence: FencingFenceToken,
    identity: FencingEffectIdentity,
    failure: unknown,
    options?: FencingCommitOptions & { now?: number },
  ): Promise<FencingOperationEffectResult>
  listEffects(): Promise<FencingEffectRecord[]>
  listOperationEffects(operationID: string): Promise<FencingEffectRecord[]>
  getEffect(kind: string, operationID: string): Promise<FencingEffectRecord | null>
  getWake(operationID: string): Promise<FencingWakeRecord | null>
  getConversationState(): Promise<Record<string, unknown> | null>
  settingsRequest(fence: FencingFenceToken, request: Request, defaults?: Record<string, unknown>): Promise<Response>
  settingsSnapshot(conversationID: string, reservationID?: string): Promise<Record<string, unknown>>
  readSettingsRows(): Promise<Map<string, unknown>>
  readOperationReceipt(operationID: string, conversationID: string): Promise<FencingOperationReceipt>
  close(): Promise<void>
}

export interface FencingSweepEntry {
  kind: string
  operationID: string
  state: FencingEffectState
  originGeneration: number
  classification: "committed" | "committed-remote" | "not-started" | "unknown" | "failed"
  observation: FencingReadbackObservation | null
}

export interface FencingSweepResult {
  label: string
  fence: FencingFenceToken
  entries: FencingSweepEntry[]
  counts: { total: number; committed: number; notStarted: number; unknown: number; failed: number }
}

export interface FencingReconcileResult {
  label: string
  operationID: string
  changes: Array<{ kind: string; operationID: string; state: FencingEffectState }>
  receipt: FencingOperationReceipt | null
  effects: FencingEffectRecord[]
}

export function boundedString(value: unknown, name: string, max?: number): string
export function finiteNumber(value: unknown, name: string): number
export function canonicalJson(value: unknown): string
export function digestValue(value: unknown): string
export function settingsView(transaction: FencingTransaction, scope: string): SettingsTransactionView
export function putWake(
  tx: FencingTransaction, scope: string, operationID: string, status: FencingWakeRecord["status"],
  fence: FencingFenceToken, now?: number,
): Promise<FencingWakeRecord>
export function readWake(tx: FencingReadTransaction, scope: string, operationID: string): Promise<FencingWakeRecord | undefined>
export function putConversationState(
  tx: FencingTransaction, scope: string, fence: FencingFenceToken, state: Record<string, unknown>, now?: number,
): Promise<{ state: FencingConversationStateRecord; changed: boolean }>
export function readConversationState(
  tx: FencingReadTransaction, scope: string,
): Promise<FencingConversationStateRecord | undefined>
export function putEffectIntent(
  tx: FencingTransaction, scope: string, fence: FencingFenceToken, input: FencingEffectIntentInput, now?: number,
): Promise<FencingOperationEffectResult>
export function putEffectDispatched(
  tx: FencingTransaction, scope: string, fence: FencingFenceToken, identity: FencingEffectIdentity, now?: number,
): Promise<{ effect: FencingEffectRecord; changed: boolean; dispatched: boolean }>
export function putEffectCompleted(
  tx: FencingTransaction, scope: string, fence: FencingFenceToken, identity: FencingEffectIdentity,
  completion: FencingCompletion, now?: number,
): Promise<FencingOperationEffectResult>
export function putEffectFailed(
  tx: FencingTransaction, scope: string, fence: FencingFenceToken, identity: FencingEffectIdentity,
  failure: unknown, now?: number,
): Promise<FencingOperationEffectResult>
export function putEffectUnknown(
  tx: FencingTransaction, scope: string, fence: FencingFenceToken, identity: FencingEffectIdentity,
  reason: string, now?: number,
): Promise<FencingOperationEffectResult>
export function settleOperationHold(
  tx: FencingTransaction, scope: string, fence: FencingFenceToken,
  input: { operationID: string; conversationID: string }, now?: number,
): Promise<{ retirement: unknown }>
export function buildOperationReceipt(
  operationID: string, conversationID: string, effects: FencingEffectRecord[], retirement: unknown,
): FencingOperationReceipt
export function operationStateFromEffects(
  operationID: string, effects: FencingEffectRecord[],
): { phase: "idle" | "failed" | "unknown" | "running"; operationID: string; settled: boolean }
export function listEffectsForOperation(
  tx: FencingReadTransaction, scope: string, operationID: string,
): Promise<FencingEffectRecord[]>

export function provisionFencedAuthority(directory: string): Promise<void>
export function openFencedAuthority(
  directory: string,
  options: { scope: string; expectedMinimumGeneration?: number },
): Promise<FencingAuthority>
export function beginOperation(
  authority: FencingAuthority,
  fence: FencingFenceToken,
  input: {
    conversationID: string
    reservationID: string
    costUSD: number
    budgetUSD: number
    effects: FencingOperationEffectInput[]
    sessionID?: string
    wake?: boolean
    state?: false | Record<string, unknown>
    now?: number
  },
): Promise<{
  label: string
  granted: { kind: "granted"; reservationID: string; date: string }
  effects: FencingEffectRecord[]
}>
export function startupSweep(
  authority: FencingAuthority,
  fence: FencingFenceToken,
  adapters?: Readonly<Record<string, FencingEffectAdapter | undefined>>,
): Promise<FencingSweepResult>
export function reconcileOperation(
  authority: FencingAuthority,
  fence: FencingFenceToken,
  adapters: Readonly<Record<string, FencingEffectAdapter | undefined>>,
  input: { operationID: string; conversationID?: string; now?: number },
): Promise<FencingReconcileResult>

export interface FencingResolutionResult {
  label: string
  operationID: string
  resolved: true
  changes: Array<{ kind: string; operationID: string; state: FencingEffectState }>
  retirement: unknown
  receipt: FencingOperationReceipt | null
  effects: FencingEffectRecord[]
}

export function resolveNotDispatchedOperation(
  authority: FencingAuthority,
  fence: FencingFenceToken,
  input: { operationID: string; conversationID: string; now?: number },
): Promise<FencingResolutionResult>
