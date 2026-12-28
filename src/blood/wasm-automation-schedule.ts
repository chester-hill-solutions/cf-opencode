export interface AutomationScheduleWasmExports {
  schedule_contract(out: number, outLength: number): number
  schedule_offset(a: number, b: number, c: number, d: number, e: number, ceiling: number, minimum: number): number
  schedule_round_trip(local: number, observed: number, candidate: number, active: number, now: number,
    future: number, catchUp: number): -1 | 0 | 1 | 2 | 3 | 4
  schedule_instant(value: number): number
  schedule_rule(version: number, cronLength: number, scheduled: number, idLength: number, trimmed: number,
    control: number, taskLength: number, revision: number, effective: number, hasPolicy: number,
    time: number, timeLength: number, zone: number, zoneLength: number, policy: number, policyLength: number): 0 | 1 | 2
  schedule_pattern(input: number, length: number, hour: number, minute: number, out: number, outLength: number): number
  schedule_start(enabled: number, scheduled: number, cron: number, timed: number, cursor: number): number
  schedule_day(months: number, days: number, week: number, either: number, nowLocal: number, activeLocal: number,
    earliest: number, future: number, previous: number): number
  schedule_minute(hours: number, low: number, high: number, day: number, earliest: number, now: number,
    offset: number, future: number, previous: number): number
  schedule_disposition(candidate: number, active: number, now: number, future: number, catchUp: number): 0 | 1 | 2 | 3 | 4
}
