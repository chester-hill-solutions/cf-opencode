import type { DailyOccurrence, DailyScheduleRule } from "./automation-schedule"
import type { AutomationScope } from "./conversation-state"
import type { SlackAutomationDestination } from "./slack-automation-destination-contract"
import type { TurnState } from "./turns"

export type AutomationDraft = Pick<DailyScheduleRule, "task" | "localTime" | "timeZone" | "missedRunPolicy"> & { cron?: string | null; scheduleEnabled?: boolean }

export interface AutomationUpdate extends AutomationDraft {
  expectedRevision: number | null
  expectedRuleID?: string | null
  expectedProfileID: string
  expectedBindingID: string | null
  enabled: boolean
  slackDelivery?: boolean
  expectedSlackDestinationURL?: string | null
}

export interface AutomationRun {
  runID: string
  trigger: "scheduled" | "manual" | "webhook"
  ruleID: string
  ruleRevision: number
  localDate: string | null
  dueAt: number | null
  at: number
  status: "queued" | "skipped" | "blocked"
  turnID?: string
  /** Current retained execution state; unknown when the referenced turn has expired. */
  executionState?: TurnState
  /** Exact Work history path, present only while the linked turn is retained. */
  turnHistoryPath?: string
  reason?: string
  slackDelivery?: "pending" | "delivered" | "blocked"
  slackDeliveryReason?: string
}

export interface AutomationStatus {
  rule: DailyScheduleRule | null
  scope: AutomationScope | null
  nextRun: (DailyOccurrence & { disposition: "scheduled" | "due" | "catch-up" | "missed" }) | null
  runs: AutomationRun[]
  slackDestination?: SlackAutomationDestination
  slackDelivery: boolean
}

export interface AutomationWebhook {
  version: string
  path: string
  enabled: boolean
  event: string
  fields: string[]
}
