/** Runtime OpenCode settings required for trustworthy foreground usage replay. */
import runtimePackage from "../runtime/opencode/package.json" with { type: "json" }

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

function policyError(message: string): Error {
  return new AccountingPolicyError(message)
}

/** Name the skew so a stale image reads as skew, not as an unexplained policy refusal. */
function versionNote(serverVersion: string | undefined): string {
  if (!serverVersion) return ""
  return ` (the runtime reports OpenCode ${serverVersion}; this Worker was built for ${EXPECTED_OPENCODE_VERSION})`
}

function documentInfo(entry: unknown, index: number): RecordValue | undefined {
  if (!record(entry)) throw policyError(`entry ${index} is not an object`)
  if (entry.type === "directory") {
    if (typeof entry.path !== "string") throw policyError(`directory entry ${index} has no path`)
    return undefined
  }
  if (entry.type !== "document" || !record(entry.info)) {
    throw policyError(`entry ${index} is not a config document or directory`)
  }
  return entry.info
}

function compactionBackground(info: RecordValue, index: number): boolean | undefined {
  if (!Object.hasOwn(info, "compaction")) return undefined
  if (!record(info.compaction)) throw policyError(`document ${index} has malformed compaction config`)
  const enabled = info.compaction.background
  if (enabled !== undefined && typeof enabled !== "boolean") {
    throw policyError(`document ${index} has malformed compaction.background setting`)
  }
  return enabled
}

function titleAgentDisabled(info: RecordValue, index: number): boolean | undefined {
  if (!Object.hasOwn(info, "agents")) return undefined
  if (!record(info.agents)) throw policyError(`document ${index} has malformed agents config`)
  if (!Object.hasOwn(info.agents, "title")) return undefined
  const title = info.agents.title
  if (!record(title)) throw policyError(`document ${index} has malformed title agent config`)
  const disabled = title.disabled
  if (disabled !== undefined && typeof disabled !== "boolean") {
    throw policyError(`document ${index} has malformed title disabled setting`)
  }
  // ConfigAgentPlugin removes a disabled agent; a later title entry recreates it unless disabled too.
  return disabled === true
}

/** Refuse a conversation image that does not carry the OpenCode version this code expects. */
export function assertOpenCodeVersion(serverVersion: unknown): void {
  if (typeof serverVersion !== "string" || !serverVersion || !EXPECTED_OPENCODE_VERSION) return
  if (serverVersion === EXPECTED_OPENCODE_VERSION) return
  throw policyError(
    `the conversation image runs OpenCode ${serverVersion}, but this Worker requires ${EXPECTED_OPENCODE_VERSION}; rebuild the image from this commit and repin its digest in wrangler.jsonc`,
  )
}

/**
 * Check config.get's ordered entries using the same precedence rules as the
 * OpenCode compaction and agent config plugins.
 */
export function assertAccountingPolicy(entries: unknown, serverVersion?: string): void {
  if (!Array.isArray(entries)) throw policyError("config entries are not an array")

  let backgroundCompaction: boolean | undefined
  let titleDisabled: boolean | undefined

  for (const [index, entry] of entries.entries()) {
    const info = documentInfo(entry, index)
    if (!info) continue
    // Compaction config is applied field by field in document order.
    backgroundCompaction = compactionBackground(info, index) ?? backgroundCompaction
    const titleSetting = titleAgentDisabled(info, index)
    if (titleSetting !== undefined) titleDisabled = titleSetting
  }

  if (backgroundCompaction !== false) {
    throw policyError("compaction.background is enabled or missing" + versionNote(serverVersion))
  }
  if (titleDisabled !== true) {
    throw policyError("the title agent is enabled or missing its disable rule" + versionNote(serverVersion))
  }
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
