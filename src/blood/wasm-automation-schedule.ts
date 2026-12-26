export interface AutomationScheduleWasmExports {
  schedule_pattern(input: number, length: number, hour: number, minute: number, out: number, outLength: number): number
  schedule_start(enabled: number, scheduled: number, cron: number, timed: number, cursor: number): number
  schedule_day(months: number, days: number, week: number, either: number, nowLocal: number, activeLocal: number,
    earliest: number, future: number, previous: number): number
  schedule_minute(hours: number, low: number, high: number, day: number, earliest: number, now: number,
    offset: number, future: number, previous: number): number
  schedule_disposition(candidate: number, active: number, now: number, future: number, catchUp: number): 0 | 1 | 2 | 3 | 4
}
