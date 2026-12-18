// Declarations for the synthetic PORT-3-FENCING-REFERENCE adapter fixture.
import type {
  FencingAdapterCapabilities, FencingAdapterOutcome, FencingAuthority, FencingCommitOptions,
  FencingEffectAdapter, FencingEffectIdentity, FencingEffectRecord, FencingFenceToken,
  FencingOperationReceipt, FencingReadbackObservation,
} from "./fencing-reference.mjs"

export { StaleFenceError } from "./fencing-reference.mjs"

export interface FencingAdapterCounters {
  dispatches: number
  readbacks: number
}

export interface FencingPromptAdapter extends FencingEffectAdapter {
  readonly kind: "prompt"
  readonly capabilities: FencingAdapterCapabilities
  counters(): FencingAdapterCounters
  state(): { prompts: Record<string, { sessionID: string; textDigest: string; acceptedAt: number; requestDigest: string }> }
}

export interface FencingProviderAdapter extends FencingEffectAdapter {
  readonly kind: "provider-charge"
  readonly capabilities: FencingAdapterCapabilities
  counters(): FencingAdapterCounters
  state(): {
    accepts: Array<{ key: string; receipt: Record<string, unknown>; acceptedAt: number; requestDigest: string }>
    byKey: Record<string, { receipt: Record<string, unknown>; acceptedAt: number; requestDigest: string }>
  }
}

export interface FencedWorkspaceApi {
  get(key: string): Promise<{ data: Uint8Array; etag: string; contentType?: string | null }>
  put(key: string, data: Uint8Array, options?: Record<string, unknown>): Promise<{ etag?: string }>
  precondition?(error: unknown): boolean
  writeCount?(): number
  readCount?(key: string): number
}

export interface FileWorkspaceApi extends FencedWorkspaceApi {
  precondition(error: unknown): boolean
  writeCount(): number
  readCount(key: string): number
  state(): {
    nextEtag: number
    writes: number
    objects: Record<string, { etag: string; contentType: string | null; dataBase64: string }>
  }
}

export interface FencingStowAdapter extends FencingEffectAdapter {
  readonly kind: "workspace-edit"
  readonly capabilities: FencingAdapterCapabilities
  counters(): FencingAdapterCounters
  state(): unknown
}

export interface FencingUsageAdapter extends FencingEffectAdapter {
  readonly kind: "usage"
  readonly capabilities: FencingAdapterCapabilities
  counters(): FencingAdapterCounters
}

export function createPromptAdapter(
  authority: FencingAuthority,
  options: { directory: string; file?: string },
): FencingPromptAdapter
export function createProviderAdapter(
  authority: FencingAuthority,
  options: { directory: string; idempotentReadback?: boolean; failAfterAccept?: boolean; file?: string },
): FencingProviderAdapter
export function createFencedWorkspaceApi(
  api: FencedWorkspaceApi,
  authority: FencingAuthority,
  fence: FencingFenceToken,
): FencedWorkspaceApi
export function createStowAdapter(authority: FencingAuthority, api: FencedWorkspaceApi): FencingStowAdapter
export function createUsageAdapter(authority: FencingAuthority): FencingUsageAdapter
export function createFileWorkspaceApi(directory: string): FileWorkspaceApi

export interface FencingDispatchResult {
  replayed: boolean
  effect: FencingEffectRecord
  outcome: FencingAdapterOutcome | null
}

export function dispatchEffect(
  authority: FencingAuthority,
  fence: FencingFenceToken,
  adapter: FencingEffectAdapter,
  identity: FencingEffectIdentity,
  payload: unknown,
  options?: FencingCommitOptions & { now?: number },
): Promise<FencingDispatchResult>

export interface FencingTurnInput {
  conversationID: string
  reservationID: string
  sessionID: string
  date: string
  costUSD: number
  budgetUSD: number
  now?: number
  prompt?: { text: string }
  workspaceEdit?: {
    expectedRevision: string
    revisionID: string
    edits: Array<{ path: string; data: string | Uint8Array; executable?: boolean; delete?: boolean }>
  }
  usage?: {
    sourceID: string
    costUSD: number
    input: number
    output: number
    assistantMessageID?: string
  }
  provider?: { amount: number }
}

export interface FencingTurnHooks {
  w0?: (event: { window: "W0"; operationID: string }) => Promise<void> | void
  w1?: (event: { window: "W1"; operationID: string; granted: unknown; effects: FencingEffectRecord[] }) => Promise<void> | void
  w2?: (event: { window: "W2"; operationID: string; effects: FencingEffectRecord[] }) => Promise<void> | void
  w3?: (event: { window: "W3"; operationID: string }) => Promise<void> | void
  w4?: (event: { window: "W4"; operationID: string; receipt: FencingOperationReceipt }) => Promise<void> | void
}

export function runTurn(
  authority: FencingAuthority,
  fence: FencingFenceToken,
  adapters: Readonly<Record<string, FencingEffectAdapter | undefined>>,
  input: FencingTurnInput,
  hooks?: FencingTurnHooks,
): Promise<FencingOperationReceipt>
