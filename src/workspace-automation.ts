import type { DailyOccurrence, DailyScheduleRule } from "./automation-schedule"
import type { AutomationScope } from "./conversation-state"
import type { SlackAutomationDestination } from "./slack-automation-destination-contract"

export type AutomationDraft = Pick<DailyScheduleRule, "task" | "localTime" | "timeZone" | "missedRunPolicy">

export interface AutomationUpdate extends AutomationDraft {
  expectedRevision: number | null
  expectedProfileID: string
  expectedBindingID: string | null
  enabled: boolean
  slackDelivery?: boolean
  expectedSlackDestinationURL?: string | null
}

export interface AutomationRun {
  runID: string
  trigger: "scheduled" | "manual"
  ruleID: string
  ruleRevision: number
  localDate: string | null
  dueAt: number | null
  at: number
  status: "queued" | "skipped" | "blocked"
  turnID?: string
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
