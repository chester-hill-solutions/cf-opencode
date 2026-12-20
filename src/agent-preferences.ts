import type { HarnessSettings } from "./settings"

export const PINNED_STARTS_HEADER = "x-aboiteau-pinned-starts"
export const AGENT_PREFERENCES_PATH = "/api/agent/preferences"
export type AgentPreferences = Pick<HarnessSettings,
  "workspaceRepo" | "workspaceBranch" | "model" | "pollSeconds" | "streaming" |
  "dailyBudgetUSD" | "maxContainers" | "permissions" | "internet" | "internetBounds" |
  "policyBounds" | "turnDeadlineAgent" | "version">

export type AgentPolicy = Pick<HarnessSettings, "dailyBudgetUSD" | "maxContainers" | "permissions">
export type AgentPolicyBounds = Omit<AgentPolicy, "permissions"> & {
  permissions: { allow: string[] | null; ask: string[]; deny: string[] }
  mandatoryDeny: string[]
}
