/** Runtime OpenCode settings required for trustworthy foreground usage replay. */
export const ACCOUNTING_POLICY_ID = "foreground-usage-v1"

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

/**
 * Check config.get's ordered entries using the same precedence rules as the
 * OpenCode compaction and agent config plugins.
 */
export function assertAccountingPolicy(entries: unknown): void {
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
    throw policyError("compaction.background is enabled or missing")
  }
  if (titleDisabled !== true) throw policyError("the title agent is enabled or missing its disable rule")
}
