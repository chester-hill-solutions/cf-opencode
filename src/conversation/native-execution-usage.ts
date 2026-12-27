import { policyBackend as backend } from "../blood/api-policy"
import type { WorkspaceCheckTurnOwner } from "./workspace-check-source"
import type { ConversationTransactionStorage } from "./mutation"
import type { NativeExecutionSample, NativeExecutionSummary } from "../native-execution"
export type { NativeExecutionSample } from "../native-execution"

export type NativeExecutionUsageStorage = Omit<ConversationTransactionStorage, "get"> & {
  get<T>(key: string): Promise<T | undefined>
  get<T>(keys: string[]): Promise<Map<string, T>>
}

interface StoredUsage {
  schemaVersion: 1
  owner: WorkspaceCheckTurnOwner
  requestID: string
  sample: NativeExecutionSample
}

interface RequestBinding {
  schemaVersion: 1
  requestID: string
  turnID: string
  owner: WorkspaceCheckTurnOwner
}

type IdentityResult = { ok: true; value: string } | { ok: false; error: string }
type InputsResult =
  | { ok: true; owner: WorkspaceCheckTurnOwner; requestID: string; sample: NativeExecutionSample }
  | { ok: false; error: string }
type MergeResult =
  | { ok: true; row: StoredUsage; changed: boolean; createBinding: boolean }
  | { ok: false; error: string }
type TurnIDsResult = { ok: true; ids: string[] } | { ok: false; error: string }
type ReadResult = { ok: true; summary: NativeExecutionSummary | null } | { ok: false; error: string }
type ChargeResult =
  | { ok: true; charge: NativeExecutionCharge }
  | { ok: false; error: string }

const PREFIX = "nativeExecutionUsage:v1:"

export function sameOwner(left: WorkspaceCheckTurnOwner, right: WorkspaceCheckTurnOwner): boolean {
  return left.turnID === right.turnID && left.sessionID === right.sessionID &&
    left.operationID === right.operationID && left.revisionID === right.revisionID
}

function invalid(result: { ok: false; error: string }): never {
  throw new Error(`Invalid native execution usage: ${result.error}`)
}

function identity(value: unknown, name: string): string {
  const result = backend.nativeExecutionIdentity<IdentityResult>({ value, name })
  if (!result.ok) invalid(result)
  return result.value
}

function turnKey(turnID: string): string {
  return PREFIX + "turn:" + encodeURIComponent(turnID)
}

function requestKey(requestID: string): string {
  return PREFIX + "request:" + encodeURIComponent(requestID)
}

/** Deployment rate for recorded machine time. Rates are supplied, never assumed. */
export interface NativeExecutionRate {
  /** USD per machine-active hour from the recorded rate card. */
  activeUSDPerHour: number
}

/** A charge is either priced or explicitly unknown; it is never an assumed zero. */
export type NativeExecutionCharge =
  | { kind: "priced"; costUSD: number }
  | { kind: "unknown"; reason: "machine_pending" | "rate_unavailable" }

/**
 * Price recorded machine active time. Without a rate a measured machine stays
 * unknown rather than free, and the recorded sample is never rewritten.
 */
export function nativeExecutionCharge(summary: NativeExecutionSummary, rate?: NativeExecutionRate): NativeExecutionCharge {
  const result = backend.nativeExecutionCharge<ChargeResult>({ summary, rate: rate ?? null })
  if (!result.ok) throw new Error(result.error)
  return result.charge
}

/** Durable per-turn execution evidence, independent of the public turn history. */
export class NativeExecutionUsage {
  constructor(private readonly storage: NativeExecutionUsageStorage) {}

  async record(ownerInput: WorkspaceCheckTurnOwner, requestIDInput: string, sampleInput: NativeExecutionSample): Promise<void> {
    const inputs = backend.nativeExecutionInputs<InputsResult>({
      owner: ownerInput, requestID: requestIDInput, sample: sampleInput,
    })
    if (!inputs.ok) invalid(inputs)
    const { owner, requestID, sample } = inputs
    const usageKey = turnKey(owner.turnID)
    const bindingKey = requestKey(requestID)

    await this.storage.transaction(async tx => {
      const [existingValue, bindingValue] = await Promise.all([
        tx.get<unknown>(usageKey), tx.get<unknown>(bindingKey),
      ])
      const merged = backend.nativeExecutionMerge<MergeResult>({
        owner, requestID, sample, existing: existingValue, binding: bindingValue,
      })
      if (!merged.ok) invalid(merged)
      if (merged.changed) await tx.put(usageKey, merged.row)
      if (merged.createBinding) {
        await tx.put(bindingKey, {
          schemaVersion: 1, requestID, turnID: owner.turnID, owner,
        } satisfies RequestBinding)
      }
    })
  }

  async get(turnIDInput: string): Promise<NativeExecutionSummary | undefined> {
    const turnID = identity(turnIDInput, "turn ID")
    return this.readSummary(turnKey(turnID), turnID)
  }

  private async readSummary(key: string, turnID: string): Promise<NativeExecutionSummary | undefined> {
    const value = await this.storage.get<unknown>(key)
    const result = backend.nativeExecutionRead<ReadResult>({ turnID, value })
    if (!result.ok) invalid(result)
    return result.summary ?? undefined
  }

  /** Validate both durable rows with the same Blood checks as record, without writing. */
  async getRequestBinding(turnIDInput: string): Promise<{ owner: WorkspaceCheckTurnOwner; requestID: string } | undefined> {
    const turnID = identity(turnIDInput, "turn ID")
    const value = await this.storage.get<StoredUsage>(turnKey(turnID))
    if (value === undefined) return undefined
    const read = backend.nativeExecutionRead<ReadResult>({ turnID, value })
    if (!read.ok) invalid(read)
    const { owner, requestID, sample } = value
    const binding = await this.storage.get<unknown>(requestKey(requestID))
    if (binding === undefined) invalid({ ok: false, error: "request binding is malformed" })
    const checked = backend.nativeExecutionMerge<MergeResult>({ owner, requestID, sample, existing: value, binding })
    if (!checked.ok) invalid(checked)
    return { owner: checked.row.owner, requestID: checked.row.requestID }
  }

  async getMany(turnIDInputs: string[]): Promise<Map<string, NativeExecutionSummary>> {
    const result = backend.nativeExecutionTurnIds<TurnIDsResult>({ values: turnIDInputs })
    if (!result.ok) invalid(result)
    const turnIDs = result.ids
    const summaries = new Map<string, NativeExecutionSummary>()
    const groups = Array.from({ length: Math.ceil(turnIDs.length / 100) }, (_, index) => turnIDs.slice(index * 100, index * 100 + 100))
    await Promise.all(groups.map(async group => {
      const rows = await this.storage.get<unknown>(group.map(turnKey))
      for (const turnID of group) {
        const value = rows.get(turnKey(turnID))
        const read = backend.nativeExecutionRead<ReadResult>({ turnID, value })
        if (!read.ok) invalid(read)
        if (read.summary) summaries.set(turnID, read.summary)
      }
    }))
    return summaries
  }

  /**
   * Attribute recorded machine time to its owning turn without changing the
   * turn or writing a second charge. Missing rates stay explicitly unknown.
   */
  async charge(turnIDInput: string, rate?: NativeExecutionRate):
    Promise<{ turnID: string; charge: NativeExecutionCharge } | undefined> {
    const turnID = identity(turnIDInput, "turn ID")
    const summary = await this.get(turnID)
    return summary ? { turnID, charge: nativeExecutionCharge(summary, rate) } : undefined
  }
}
