import type { HarnessSettings } from "./settings"

export const PINNED_STARTS_HEADER = "x-aboiteau-pinned-starts"
export const AGENT_PREFERENCES_PATH = "/api/agent/preferences"
export type AgentPreferences = Pick<HarnessSettings,
  "workspaceRepo" | "workspaceBranch" | "model" | "pollSeconds" | "streaming" |
  "dailyBudgetUSD" | "maxContainers" | "permissions" | "version">
