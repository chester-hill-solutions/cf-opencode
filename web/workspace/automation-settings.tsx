import { persistedDraft } from "./schedule-pattern"
import { Status } from "@aboiteau/ui"
import type { DailyOccurrence, DailyScheduleRule } from "../../src/automation-schedule"
import { automationReasonAdvice } from "../shared/contracts/automation-delivery"
import type { AutomationScope } from "../../src/conversation-state"
import type { AutomationDraft, AutomationRun, AutomationStatus } from "../../src/workspace-automation"

export interface Edit {
  draft: AutomationDraft
  ruleID: string | null
  revision: number | null
  scope: AutomationScope
}

const executionStatus: Record<NonNullable<AutomationRun["executionState"]>, string> = {
  queued: "Turn queued", accepted: "Turn accepted", dispatched: "Turn starting", running: "Turn running",
  completed: "Turn completed", failed: "Turn failed", cancelled: "Turn cancelled", unknown: "Execution state unknown",
}

export function executionLabel(run: AutomationRun): string | null {
  if (!run.executionState) return null
  if (run.executionState === "unknown" && !run.turnHistoryPath) return "Turn history unavailable"
  return executionStatus[run.executionState]
}

const nextRunLabel: Record<NonNullable<AutomationStatus["nextRun"]>["disposition"], string> = {
  scheduled: "Next run", due: "Due now", "catch-up": "Catch-up due", missed: "Missed occurrence",
}

export function reasonText(run: AutomationRun): string {
  const advice = automationReasonAdvice[run.reason ?? ""]
  return advice ? advice.reason + " " + advice.next : "This run could not start. Open this run in Work for details."
}

export function defaults(): AutomationDraft {
  return { task: "", localTime: "09:00", timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, missedRunPolicy: "skip" }
}

export function settings(rule: AutomationDraft): AutomationDraft {
  return persistedDraft(rule)
}

export function ScheduleTime({ run, timeZone }: { run: DailyOccurrence; timeZone: string }) {
  const date = new Date(run.dueAt)
  return <time dateTime={date.toISOString()}>{date.toLocaleString("en-CA", { timeZone, dateStyle: "medium", timeStyle: "short" })} ({timeZone})</time>
}

export function ScheduleSummary({ rule, nextRun }: { rule: DailyScheduleRule; nextRun: AutomationStatus["nextRun"] }) {
  return (
    <div className="work-actions automation-summary">
      <Status>{rule.enabled ? "Enabled" : "Paused"}</Status>
      {rule.scheduleEnabled === false && <Status>Schedule off</Status>}
      {nextRun && <span>{nextRunLabel[nextRun.disposition]} <ScheduleTime run={nextRun} timeZone={rule.timeZone} /></span>}
    </div>
  )
}

export function scheduleUpdate({ draft, ruleID, revision, scope }: Edit, enabled: boolean, slackDelivery: boolean, slackURL: string | undefined) {
  return { ...persistedDraft(draft), enabled, expectedRuleID: ruleID, expectedRevision: revision, expectedProfileID: scope.profileID, expectedBindingID: scope.bindingID,
    slackDelivery, expectedSlackDestinationURL: slackDelivery ? slackURL ?? null : null }
}


export type Preview = { nextRun: DailyOccurrence | null; nextRuns?: DailyOccurrence[]; description?: string }

export function PreviewTimes({ preview, timeZone }: { preview: Preview; timeZone: string }) {
  const times = preview.nextRuns ?? (preview.nextRun ? [preview.nextRun] : [])
  return (
    <div className="automation-preview" role="status">
      <strong>Preview · {preview.description ?? "Upcoming runs"}</strong>
      {times.length ? <ol>{times.map(run => (
        <li key={run.dueAt}><ScheduleTime run={run} timeZone={timeZone} /></li>
      ))}</ol> : <p>No future occurrence found.</p>}
    </div>
  )
}
