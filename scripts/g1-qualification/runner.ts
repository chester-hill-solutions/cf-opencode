import { redactionFindings, type ObservedValue, type ReceiptCheck } from "./receipt"
import type { HttpClient, HttpResult } from "./http"
import type { D1Like } from "./d1"
import type { CoreFixture, SeedKey } from "./seed"
import type { CandidateSnapshot } from "./receipt"
import type { EgressSeams, LifecycleSeams, PlatformFaultMode, R2Probe } from "./seams"
import type { BrowserSessionSeam } from "./browser-session"

export interface SuiteSeams {
  now: () => number
  sleep: (ms: number) => Promise<void>
  leaseRenewalMaxWaitMs: number
  leaseRenewalPollMs: number
  turnWaitMaxMs: number
  turnWaitPollMs: number
  queueBlockedMaxWaitMs: number
  queueBlockedPollMs: number
  sseRevokeMaxWaitMs: number
  revokeKey?: (key: SeedKey) => Promise<void>
  platformFault?: (mode: PlatformFaultMode) => Promise<void>
}

export const DEFAULT_SEAMS: SuiteSeams = {
  now: () => Date.now(),
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  leaseRenewalMaxWaitMs: 10 * 60_000,
  leaseRenewalPollMs: 5_000,
  turnWaitMaxMs: 60_000,
  turnWaitPollMs: 1_000,
  queueBlockedMaxWaitMs: 5 * 60_000,
  queueBlockedPollMs: 2_000,
  sseRevokeMaxWaitMs: 4_000,
}

export interface SuiteContext {
  client: HttpClient
  operatorToken: string
  fixture: CoreFixture
  db: D1Like
  runID: string
  seams?: Partial<SuiteSeams>
  secretScan?: { secrets: readonly string[]; markers: readonly string[] }
  candidate?: CandidateSnapshot
  egress?: EgressSeams
  r2?: R2Probe
  lifecycle?: LifecycleSeams
  browserSession?: BrowserSessionSeam
}

export function resolveSeams(ctx: SuiteContext): SuiteSeams {
  return { ...DEFAULT_SEAMS, ...ctx.seams }
}

export function scanSubject(ctx: SuiteContext) {
  return {
    secrets: [...ctx.fixture.secretScan.secrets, ctx.operatorToken, ...(ctx.secretScan?.secrets ?? [])],
    markers: [...ctx.fixture.secretScan.markers, ...(ctx.secretScan?.markers ?? [])],
  }
}

export function responseLeaks(value: unknown, ctx: SuiteContext): boolean {
  return redactionFindings(value, scanSubject(ctx)).length > 0
}

export interface SuiteOutput {
  suite: string
  checks: ReceiptCheck[]
  limitations: string[]
  residuals: string[]
}

export interface CheckObservation {
  pass: boolean
  observed: Record<string, ObservedValue | undefined>
  counts?: Record<string, number>
  inputHashes?: string[]
}

function definedObserved(input: Record<string, ObservedValue | undefined>): Record<string, ObservedValue> {
  const output: Record<string, ObservedValue> = {}
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) output[key] = value
  }
  return output
}

function failureCode(error: unknown): string {
  if (typeof error === "object" && error !== null && typeof (error as { code?: unknown }).code === "string") {
    const code = (error as { code: string }).code
    if (/^[a-z0-9_.-]{1,80}$/.test(code)) return code
  }
  return "exception"
}

export class CheckRecorder {
  readonly checks: ReceiptCheck[] = []

  constructor(readonly suite: string) {}

  async record(checkID: string, expected: string | number | boolean, work: () => Promise<CheckObservation>): Promise<void> {
    const startedAt = Date.now()
    try {
      const observation = await work()
      const latencyMs = Date.now() - startedAt
      this.checks.push({
        checkID,
        expected,
        observed: definedObserved(observation.observed),
        pass: observation.pass,
        latencyMs,
        ...(observation.counts ? { counts: observation.counts } : {}),
        ...(observation.inputHashes ? { inputHashes: observation.inputHashes } : {}),
      })
    } catch (error) {
      if (process.env.G1_DEBUG === "1") {
        const message = error instanceof Error
          ? error.message
          : typeof error === "object" && error !== null ? JSON.stringify(error) : String(error)
        console.error("G1_CHECK_ERROR", checkID, message.slice(0, 240))
      }
      this.checks.push({
        checkID,
        expected,
        observed: { code: failureCode(error) },
        pass: false,
        latencyMs: Date.now() - startedAt,
      })
    }
  }

  output(limitations: string[], residuals: string[]): SuiteOutput {
    return { suite: this.suite, checks: this.checks, limitations, residuals }
  }
}


export const MCP_ACCEPT_HEADERS = { accept: "application/json, text/event-stream" } as const

/** MCP streamable HTTP may answer JSON directly or as SSE data frames. */
export function mcpPayload(result: HttpResult): unknown {
  if (result.json !== undefined) return result.json
  const line = (result.text ?? "").split(/\r?\n/).find(item => item.startsWith("data:"))
  if (!line) return undefined
  try {
    return JSON.parse(line.slice(5).trim()) as unknown
  } catch {
    return undefined
  }
}

/** Small branch-free helpers keep qualification check callbacks readable and lint-complexity low. */
export function all(...values: boolean[]): boolean { return values.every(Boolean) }
export function any(...values: boolean[]): boolean { return values.some(Boolean) }
export function or<T>(value: T | null | undefined, fallback: T): T {
  return value === null || value === undefined ? fallback : value
}
export function val(value: unknown, key: string): unknown {
  const record = asRecord(value)
  return record === undefined ? undefined : record[key]
}
export function at(value: unknown, ...keys: string[]): unknown {
  let current = value
  for (const key of keys) current = val(current, key)
  return current
}
export function stringAt(value: unknown, ...keys: string[]): string | undefined {
  const found = at(value, ...keys)
  return typeof found === "string" ? found : undefined
}
export function numberAt(value: unknown, ...keys: string[]): number | undefined {
  const found = at(value, ...keys)
  return typeof found === "number" && Number.isFinite(found) ? found : undefined
}
export function booleanAt(value: unknown, ...keys: string[]): boolean | undefined {
  const found = at(value, ...keys)
  return typeof found === "boolean" ? found : undefined
}
export function choose<T>(condition: boolean, yes: T, no: T): T {
  return condition ? yes : no
}
export function firstRecord(value: unknown): Record<string, unknown> | undefined {
  const list = Array.isArray(value) ? value : []
  return asRecord(list[0])
}
export function hasText(value: unknown): boolean {
  return typeof value === "string" && value.length > 0
}
export function records(value: unknown): Array<Record<string, unknown> | undefined> {
  if (!Array.isArray(value)) return []
  return value.map(asRecord)
}
export function arrayCount(value: unknown): number {
  return Array.isArray(value) ? value.length : -1
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

export function stringField(value: unknown, key: string): string | undefined {
  const record = asRecord(value)
  const field = record?.[key]
  return typeof field === "string" ? field : undefined
}

export function numberField(value: unknown, key: string): number | undefined {
  const record = asRecord(value)
  const field = record?.[key]
  return typeof field === "number" && Number.isFinite(field) ? field : undefined
}

export function booleanField(value: unknown, key: string): boolean | undefined {
  const record = asRecord(value)
  const field = record?.[key]
  return typeof field === "boolean" ? field : undefined
}

function optionalStringField(value: Record<string, unknown> | undefined, key: string): string | undefined {
  const field = value?.[key]
  return typeof field === "string" ? field : undefined
}

function optionalNumberField(value: Record<string, unknown> | undefined, key: string): number | undefined {
  const field = value?.[key]
  return typeof field === "number" && Number.isFinite(field) ? field : undefined
}

export function quotaFromBody(body: unknown): { limit?: string; scope?: string; used?: number; max?: number } {
  const quota = asRecord(asRecord(body)?.quota)
  return {
    limit: optionalStringField(quota, "limit"),
    scope: optionalStringField(quota, "scope"),
    used: optionalNumberField(quota, "used"),
    max: optionalNumberField(quota, "max"),
  }
}

export function conversationPath(fixture: CoreFixture, key: string, suffix = ""): string {
  return `/api/conversations/${encodeURIComponent(key)}${suffix ? "/" + suffix : ""}`
}

export function apiKeyID(token: string): string | undefined {
  const match = /^ska_v1_([0-9a-f]{24})_/.exec(token)
  return match?.[1]
}

export async function waitForPoll<T>(
  seams: SuiteSeams,
  maxWaitMs: number,
  pollMs: number,
  probe: () => Promise<{ done: boolean; value?: T }>,
): Promise<{ done: boolean; value?: T; polls: number }> {
  const start = seams.now()
  const maxPolls = Math.max(1, Math.ceil(maxWaitMs / Math.max(1, pollMs)) + 1)
  let polls = 0
  for (;;) {
    polls += 1
    const result = await probe()
    if (result.done) return { done: true, ...(result.value === undefined ? {} : { value: result.value }), polls }
    if (seams.now() - start >= maxWaitMs || polls >= maxPolls) return { done: false, polls }
    await seams.sleep(pollMs)
  }
}
