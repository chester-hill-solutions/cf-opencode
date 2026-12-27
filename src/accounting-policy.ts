/** Runtime OpenCode settings required for trustworthy foreground usage replay. */
import runtimePackage from "../runtime/opencode/package.json" with { type: "json" }
import { policyBackend as backend } from "./blood/api-policy"

export const ACCOUNTING_POLICY_ID = "foreground-usage-v1"

/**
 * The OpenCode version this Worker's policy and its conversation image must
 * agree on. The image carries the same package pin, so a mismatch means a
 * stale image digest was deployed with newer Worker code.
 */
export const EXPECTED_OPENCODE_VERSION = runtimePackage.dependencies["@opencode/server"]

export const ACCOUNTING_POLICY_CONFIG = {
  compaction: { background: false },
  agents: { title: { disabled: true } },
} as const

export const ACCOUNTING_POLICY_CONTENT = JSON.stringify(ACCOUNTING_POLICY_CONFIG)

/** A policy gate is not a transport failure and must not recycle active work. */
export class AccountingPolicyError extends Error {
  constructor(message: string) {
    super(`OpenCode accounting policy is not effective: ${message}`)
    this.name = "AccountingPolicyError"
  }
}

type RecordValue = Record<string, unknown>

function record(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function expectedVersion(): string {
  return typeof EXPECTED_OPENCODE_VERSION === "string" ? EXPECTED_OPENCODE_VERSION : ""
}

function checkPolicy(result: { ok: boolean; error: string }): void {
  if (!result.ok) throw new AccountingPolicyError(result.error)
}

/** Refuse a conversation image that does not carry the OpenCode version this code expects. */
export function assertOpenCodeVersion(serverVersion: unknown): void {
  checkPolicy(backend.assertOpenCodeVersion({
    serverVersion: serverVersion === undefined ? null : serverVersion,
    expectedVersion: expectedVersion(),
  }))
}

/**
 * Check config.get's ordered entries using the same precedence rules as the
 * OpenCode compaction and agent config plugins.
 */
export function assertAccountingPolicy(entries: unknown, serverVersion?: string): void {
  checkPolicy(backend.assertAccountingPolicy({
    entries,
    serverVersion: serverVersion ?? null,
    expectedVersion: expectedVersion(),
  }))
}

/** The client surface the policy gate needs; server info is best-effort. */
export interface AccountingConfigClient {
  config: { get(): Promise<unknown> }
  server?: { info(): Promise<unknown> }
}

/**
 * Verify the effective policy. Only a failed gate asks the runtime for its
 * version, so a healthy dispatch makes no extra request; a failure names the
 * skew and refuses an image built from another OpenCode generation.
 */
export async function verifyAccountingPolicy(client: AccountingConfigClient): Promise<void> {
  const entries = await client.config.get()
  try {
    assertAccountingPolicy(entries)
  } catch (error) {
    const info = client.server ? await client.server.info().catch(() => undefined) : undefined
    const version = record(info) && typeof info.version === "string" ? info.version : undefined
    assertOpenCodeVersion(version)
    if (version) assertAccountingPolicy(entries, version)
    throw error
  }
}
