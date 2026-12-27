import { parseCron } from "../shared/contracts/automation-cron"
import type { AutomationDraft } from "../../src/workspace-automation"

export type Repeat = "daily" | "weekdays" | "weekly" | "cron"
export type ScheduleDraft = AutomationDraft & { repeat?: Repeat }
export const dayLabels = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]

function at(time: string) {
  const [hour, minute] = time.split(":")
  return Number(minute) + " " + Number(hour) + " * * "
}

/** Recognise only presets we can round-trip exactly. Preserve other expressions as written. */
export function frequency({ repeat, cron, localTime }: ScheduleDraft): Repeat {
  if (repeat) return repeat
  if (cron === undefined || cron === null) return "daily"
  if (!cron.startsWith(at(localTime))) return "cron"
  const days = cron.slice(at(localTime).length)
  if (days === "1-5") return "weekdays"
  return /^[0-6](,[0-6])*$/.test(days) ? "weekly" : "cron"
}

export function selectedDays(draft: ScheduleDraft) {
  if (frequency(draft) !== "weekly") return []
  return draft.cron?.slice(at(draft.localTime).length).split(",").filter(Boolean).map(Number) ?? []
}

export function repeatAt(draft: ScheduleDraft, repeat: Repeat, time = draft.localTime, days = selectedDays(draft)) {
  const localTime = repeat === "cron" && !time ? "09:00" : time
  let cron: string | null = null
  if (repeat === "cron") cron = draft.cron ?? at(localTime) + "*"
  if (repeat === "weekdays") cron = at(localTime) + "1-5"
  if (repeat === "weekly") cron = at(localTime) + [...days].sort().join(",")
  return { ...draft, localTime, repeat, cron }
}

export function describeTiming(draft: ScheduleDraft) {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(draft.localTime)) return undefined
  if (frequency(draft) === "daily") return "Every day at " + draft.localTime
  try { return parseCron(draft.cron ?? "").description } catch { return undefined }
}

/** Never carry presentation fields, tasks or secrets into a preview. */
export function timing({ localTime, timeZone, cron }: AutomationDraft) {
  return { localTime, timeZone, cron: cron?.trim() ?? null }
}

export function persistedDraft(draft: AutomationDraft) {
  const { task, missedRunPolicy, scheduleEnabled = true } = draft
  return { task, missedRunPolicy, scheduleEnabled, ...timing(draft) }
}
