import { turnsBackend as backend } from "./blood/api-turns"
import type { makeClient } from "./opencode"
import type { CheckpointManifest } from "./state"
import { digestRuntimeContext } from "./runtime-quiescence"

export interface RuntimeUpgradePending {
  planID: string
  conversationID: string
  sessionID: string
  contextDigest: string
  sourceGeneration: string
  targetImage: string
  checkpointManifest: CheckpointManifest
  startedAt: number
}

export interface RuntimeUpgradeCompletion extends RuntimeUpgradePending {
  targetGeneration: string
  completedAt: number
}

export type RuntimeUpgradeClient = Pick<ReturnType<typeof makeClient>["session"], "get" | "context">

export interface VerifyRestoredRuntimeUpgradeInput {
  pending: RuntimeUpgradePending | unknown
  client: RuntimeUpgradeClient
  actualTargetImage: string
  eventPersistence: boolean
  currentGeneration: string
  signal?: AbortSignal
  /** Tests may lower the production 10-second read deadline. */
  timeoutMs?: number
  /** Tests may provide a stable completion time. */
  completedAt?: number
}

export class RuntimeUpgradeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "RuntimeUpgradeError"
  }
}

/**
 * Validate a persisted migration intent before it can control image selection.
 * A split checkpoint with both parts and a content-addressed target are required.
 */
export function parseRuntimeUpgradePending(value: unknown): RuntimeUpgradePending {
  const result = backend.parseRuntimeUpgradePending<RuntimeUpgradePending>(value)
  if (!result.ok || result.value === undefined) {
    throw new RuntimeUpgradeError(result.error ?? "runtime upgrade intent is malformed")
  }
  return result.value
}

const SESSION_ERROR = "original session was not restored"
const CONTEXT_ERROR = "original session history is unreadable"

function verifyInput(input: VerifyRestoredRuntimeUpgradeInput, pending: RuntimeUpgradePending, timeoutMs: number) {
  return {
    pending,
    actualTargetImage: input.actualTargetImage,
    eventPersistence: input.eventPersistence,
    currentGeneration: input.currentGeneration,
    timeoutMs,
  }
}

/** Runs the pre-client checks (pending, image, events, generation, timeout) in Blood. */
function preflightRuntimeUpgrade(input: VerifyRestoredRuntimeUpgradeInput, pending: RuntimeUpgradePending): number {
  const preflight = backend.verifyRestoredRuntimeUpgrade<RuntimeUpgradeCompletion>({
    ...verifyInput(input, pending, input.timeoutMs ?? 0),
    timeoutMs: input.timeoutMs === undefined ? null : input.timeoutMs,
    session: null,
    context: null,
    contextDigest: "",
    completedAt: 0,
  })
  if (!preflight.ok && preflight.error !== SESSION_ERROR) {
    throw new RuntimeUpgradeError(preflight.error ?? "runtime upgrade intent is malformed")
  }
  const resolved = backend.runtimeUpgradeTimeoutMs(input.timeoutMs === undefined ? null : input.timeoutMs)
  if (!resolved.ok || resolved.value === undefined) {
    throw new RuntimeUpgradeError(resolved.error ?? "invalid restore verification timeout")
  }
  return resolved.value
}

function verifySessionStage(
  input: VerifyRestoredRuntimeUpgradeInput,
  pending: RuntimeUpgradePending,
  timeoutMs: number,
  session: unknown,
): void {
  const check = backend.verifyRestoredRuntimeUpgrade<RuntimeUpgradeCompletion>({
    ...verifyInput(input, pending, timeoutMs),
    session,
    context: null,
    contextDigest: "",
    completedAt: 0,
  })
  if (!check.ok && check.error !== CONTEXT_ERROR) {
    throw new RuntimeUpgradeError(check.error ?? SESSION_ERROR)
  }
}

function completeRuntimeUpgrade(request: {
  input: VerifyRestoredRuntimeUpgradeInput
  pending: RuntimeUpgradePending
  timeoutMs: number
  session: unknown
  context: unknown
  contextDigest: string
}): RuntimeUpgradeCompletion {
  const result = backend.verifyRestoredRuntimeUpgrade<RuntimeUpgradeCompletion>({
    ...verifyInput(request.input, request.pending, request.timeoutMs),
    session: request.session,
    context: request.context,
    contextDigest: request.contextDigest,
    completedAt: request.input.completedAt ?? Date.now(),
  })
  if (!result.ok || result.value === undefined) {
    throw new RuntimeUpgradeError(result.error ?? "restored session history could not be verified")
  }
  return result.value
}

function freezeCompletion(completion: RuntimeUpgradeCompletion): Readonly<RuntimeUpgradeCompletion> {
  const stateArchive = completion.checkpointManifest.state
  if (stateArchive === undefined) {
    throw new RuntimeUpgradeError(backend.runtimeUpgradeRestoreError(false, null))
  }
  return Object.freeze({
    ...completion,
    checkpointManifest: Object.freeze({
      ...completion.checkpointManifest,
      workspace: Object.freeze({ ...completion.checkpointManifest.workspace }),
      state: Object.freeze({ ...stateArchive }),
    }),
  })
}

/**
 * Restore barrier to call before caching readiness or allowing ensureSession to
 * replace/create a session. The caller owns DO admission/recovery/usage fences.
 * Validation and decisions run in blood/backend/runtime_upgrade.blood.
 */
export async function verifyRestoredRuntimeUpgrade(
  input: VerifyRestoredRuntimeUpgradeInput,
): Promise<Readonly<RuntimeUpgradeCompletion>> {
  const pending = parseRuntimeUpgradePending(input.pending)
  const timeoutMs = preflightRuntimeUpgrade(input, pending)
  const controller = new AbortController()
  const abortFromCaller = () => controller.abort()
  if (input.signal?.aborted) controller.abort()
  else input.signal?.addEventListener("abort", abortFromCaller, { once: true })
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const signal = controller.signal
  try {
    const session = await withinDeadline(
      input.client.get({ sessionID: pending.sessionID }, { signal }), signal,
    )
    verifySessionStage(input, pending, timeoutMs, session)
    const context = await withinDeadline(
      input.client.context({ sessionID: pending.sessionID }, { signal }), signal,
    )
    const contextDigest = Array.isArray(context) ? await digestRuntimeContext(context) : ""
    const completion = completeRuntimeUpgrade({ input, pending, timeoutMs, session, context, contextDigest })
    return freezeCompletion(completion)
  } catch (error) {
    if (signal.aborted) {
      throw new RuntimeUpgradeError(backend.runtimeUpgradeRestoreError(true, null))
    }
    if (error instanceof RuntimeUpgradeError) throw error
    throw new RuntimeUpgradeError(backend.runtimeUpgradeRestoreError(false, null))
  } finally {
    clearTimeout(timer)
    input.signal?.removeEventListener("abort", abortFromCaller)
  }
}

function withinDeadline<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new RuntimeUpgradeError("runtime verification was cancelled"))
  let onAbort: (() => void) | undefined
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new RuntimeUpgradeError("runtime verification was cancelled"))
    signal.addEventListener("abort", onAbort, { once: true })
  })
  return Promise.race([promise, aborted]).finally(() => {
    if (onAbort) signal.removeEventListener("abort", onAbort)
  })
}
