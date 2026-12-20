import type { WorkspaceCheckTurnOwner } from "./workspace-check-source"
import type { ConversationTransactionStorage } from "./mutation"
import { summarizeNativeExecution, type NativeExecutionSample, type NativeExecutionSummary } from "../native-execution"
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

const PREFIX = "nativeExecutionUsage:v1:"
const SHA256 = /^[a-f0-9]{64}$/
const OWNER_FIELDS = ["turnID", "sessionID", "operationID", "revisionID"]

function invalid(reason: string): never {
  throw new Error(`Invalid native execution usage: ${reason}`)
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function exactKeys(value: Record<string, unknown>, fields: readonly string[]): boolean {
  return Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field))
}

function identity(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 256 || value.includes("\0")) {
    invalid(`${name} is invalid`)
  }
  return value
}

function parseOwner(value: unknown): WorkspaceCheckTurnOwner {
  if (!record(value) || !exactKeys(value, OWNER_FIELDS)) invalid("owner is malformed")
  return {
    turnID: identity(value.turnID, "turn ID"),
    sessionID: identity(value.sessionID, "session ID"),
    operationID: identity(value.operationID, "operation ID"),
    revisionID: identity(value.revisionID, "base revision"),
  }
}

export function sameOwner(left: WorkspaceCheckTurnOwner, right: WorkspaceCheckTurnOwner): boolean {
  return OWNER_FIELDS.every(field => left[field as keyof WorkspaceCheckTurnOwner] === right[field as keyof WorkspaceCheckTurnOwner])
}

function parseEmptySample(value: Record<string, unknown>, state: "pending" | "not_started"): NativeExecutionSample {
  if (!exactKeys(value, ["state"])) invalid("sample has unknown fields")
  return { state }
}

function parseMeasuredSample(value: Record<string, unknown>): NativeExecutionSample {
  const fields = ["state", "startedAt", "stoppedAt", "machineIdentitySHA256", "receiptSHA256"]
  if (!exactKeys(value, fields)) invalid("sample has unknown fields")
  if (!Number.isSafeInteger(value.startedAt) || (value.startedAt as number) < 0 ||
    !Number.isSafeInteger(value.stoppedAt) || (value.stoppedAt as number) < (value.startedAt as number)) {
    invalid("measurement time range is invalid")
  }
  if (typeof value.machineIdentitySHA256 !== "string" || !SHA256.test(value.machineIdentitySHA256) ||
    typeof value.receiptSHA256 !== "string" || !SHA256.test(value.receiptSHA256)) {
    invalid("measurement digest is invalid")
  }
  return {
    state: "measured",
    startedAt: value.startedAt as number,
    stoppedAt: value.stoppedAt as number,
    machineIdentitySHA256: value.machineIdentitySHA256,
    receiptSHA256: value.receiptSHA256,
  }
}

function parseSample(value: unknown): NativeExecutionSample {
  if (!record(value) || typeof value.state !== "string") invalid("sample is malformed")
  if (value.state === "pending") return parseEmptySample(value, "pending")
  if (value.state === "not_started") return parseEmptySample(value, "not_started")
  if (value.state === "measured") return parseMeasuredSample(value)
  return invalid("sample has an unknown state")
}

function turnKey(turnID: string): string {
  return PREFIX + "turn:" + encodeURIComponent(turnID)
}

function requestKey(requestID: string): string {
  return PREFIX + "request:" + encodeURIComponent(requestID)
}

function parseStored(value: unknown, expectedTurnID: string): StoredUsage {
  const fields = ["schemaVersion", "owner", "requestID", "sample"]
  if (!record(value) || !exactKeys(value, fields) || value.schemaVersion !== 1) invalid("stored usage row is malformed")
  const owner = parseOwner(value.owner)
  const requestID = identity(value.requestID, "request ID")
  if (owner.turnID !== expectedTurnID) invalid("stored usage turn does not match its key")
  return { schemaVersion: 1, owner, requestID, sample: parseSample(value.sample) }
}

function parseRequestBinding(value: unknown, requestID: string): RequestBinding {
  const fields = ["schemaVersion", "requestID", "turnID", "owner"]
  if (!record(value) || !exactKeys(value, fields) || value.schemaVersion !== 1 || value.requestID !== requestID) {
    invalid("request binding is malformed")
  }
  const owner = parseOwner(value.owner)
  const turnID = identity(value.turnID, "turn ID")
  if (owner.turnID !== turnID) invalid("request binding owner does not match its turn")
  return { schemaVersion: 1, requestID, turnID, owner }
}

function readSummary(value: unknown, turnID: string): NativeExecutionSummary | undefined {
  if (value === undefined) return undefined
  return summarizeNativeExecution(parseStored(value, turnID).sample)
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
  if (summary.state === "not_started") return { kind: "priced", costUSD: 0 }
  if (summary.costUSD !== null) return { kind: "priced", costUSD: summary.costUSD }
  if (summary.state === "pending" || summary.activeMs === null) return { kind: "unknown", reason: "machine_pending" }
  if (!rate) return { kind: "unknown", reason: "rate_unavailable" }
  // The rate is only consulted to price an unmeasured charge: a recorded price or a
  // confirmed no-start returned above, so an invalid rate is rejected lazily.
  if (typeof rate.activeUSDPerHour !== "number" || !Number.isFinite(rate.activeUSDPerHour) || rate.activeUSDPerHour < 0) {
    throw new Error("Invalid native execution rate")
  }
  return { kind: "priced", costUSD: summary.activeMs / 3_600_000 * rate.activeUSDPerHour }
}

interface RecordInputs {
  owner: WorkspaceCheckTurnOwner
  requestID: string
  existingValue: unknown
  bindingValue: unknown
  sample: NativeExecutionSample
}

function assertRecordBinding(
  existing: StoredUsage | undefined,
  binding: RequestBinding | undefined,
  owner: WorkspaceCheckTurnOwner,
  requestID: string,
): void {
  if (existing && (!sameOwner(existing.owner, owner) || existing.requestID !== requestID)) {
    invalid("turn grant already belongs to another native request")
  }
  if (binding && (binding.turnID !== owner.turnID || !sameOwner(binding.owner, owner))) {
    invalid("native request ID was rebound to another turn grant")
  }
  if (Boolean(existing) !== Boolean(binding)) invalid("stored turn and request binding disagree")
}

function mergeRecord(input: RecordInputs): { row: StoredUsage; changed: boolean; createBinding: boolean } {
  const { owner, requestID, existingValue, bindingValue, sample } = input
  const existing = existingValue === undefined ? undefined : parseStored(existingValue, owner.turnID)
  const binding = bindingValue === undefined ? undefined : parseRequestBinding(bindingValue, requestID)
  assertRecordBinding(existing, binding, owner, requestID)
  const next = nextSample(existing?.sample, sample)
  return { row: { schemaVersion: 1, owner, requestID, sample: next }, changed: next !== existing?.sample, createBinding: !binding }
}

/** Durable per-turn execution evidence, independent of the public turn history. */
export class NativeExecutionUsage {
  constructor(private readonly storage: NativeExecutionUsageStorage) {}

  async record(ownerInput: WorkspaceCheckTurnOwner, requestIDInput: string, sampleInput: NativeExecutionSample): Promise<void> {
    const owner = parseOwner(ownerInput)
    const requestID = identity(requestIDInput, "request ID")
    const sample = parseSample(sampleInput)
    const usageKey = turnKey(owner.turnID)
    const bindingKey = requestKey(requestID)

    await this.storage.transaction(async tx => {
      const [existingValue, bindingValue] = await Promise.all([
        tx.get<unknown>(usageKey), tx.get<unknown>(bindingKey),
      ])
      const merged = mergeRecord({ owner, requestID, existingValue, bindingValue, sample })
      if (merged.changed) await tx.put(usageKey, merged.row)
      if (merged.createBinding) await tx.put(bindingKey, { schemaVersion: 1, requestID, turnID: owner.turnID, owner } satisfies RequestBinding)
    })
  }

  async get(turnIDInput: string): Promise<NativeExecutionSummary | undefined> {
    const turnID = identity(turnIDInput, "turn ID")
    return readSummary(await this.storage.get<unknown>(turnKey(turnID)), turnID)
  }

  /** Exact retained request binding for passive receipt reads; never searches other turns. */
  async getRequestBinding(turnIDInput: string): Promise<{ owner: WorkspaceCheckTurnOwner; requestID: string } | undefined> {
    const turnID = identity(turnIDInput, "turn ID")
    const value = await this.storage.get<unknown>(turnKey(turnID))
    if (value === undefined) return undefined
    const row = parseStored(value, turnID)
    const binding = parseRequestBinding(await this.storage.get<unknown>(requestKey(row.requestID)), row.requestID)
    if (binding.turnID !== turnID || !sameOwner(binding.owner, row.owner)) invalid("stored turn and request binding disagree")
    return { owner: row.owner, requestID: row.requestID }
  }

  async getMany(turnIDInputs: string[]): Promise<Map<string, NativeExecutionSummary>> {
    if (!Array.isArray(turnIDInputs)) invalid("turn IDs are malformed")
    const turnIDs = [...new Set(turnIDInputs.map(value => identity(value, "turn ID")))]
    const result = new Map<string, NativeExecutionSummary>()
    const groups = Array.from({ length: Math.ceil(turnIDs.length / 100) }, (_, index) => turnIDs.slice(index * 100, index * 100 + 100))
    await Promise.all(groups.map(async group => {
      const rows = await this.storage.get<unknown>(group.map(turnKey))
      for (const turnID of group) {
        const value = rows.get(turnKey(turnID))
        const publicValue = readSummary(value, turnID)
        if (publicValue) result.set(turnID, publicValue)
      }
    }))
    return result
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

function nextSample(current: NativeExecutionSample | undefined, incoming: NativeExecutionSample): NativeExecutionSample {
  if (!current) return incoming
  if (current.state === "pending") {
    if (incoming.state === "pending") return current
    return incoming
  }
  if (incoming.state === "pending") return current
  if (JSON.stringify(current) !== JSON.stringify(incoming)) invalid("terminal execution sample changed")
  return current
}
