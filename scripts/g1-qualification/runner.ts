import { redactionFindings, type ObservedValue, type ReceiptCheck } from "./receipt"
import type { HttpClient } from "./http"
import type { D1Like } from "./d1"
import type { CoreFixture, SeedKey } from "./seed"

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
