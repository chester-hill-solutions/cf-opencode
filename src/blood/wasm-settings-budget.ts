export interface SettingsBudgetWasmExports {
  settings_daily_plan(out: number, length: number): number
  settings_counter_delta(value: number): number
  settings_usage_history(opening: number, unknown: number): 1 | 2 | 3
  settings_budget_include(key: number, length: number, day: number): number
  settings_budget_valid(value: number): number
  settings_budget_add(total: number, cost: number): number
  settings_budget_admitted(actual: number, reserved: number): number
  settings_budget_remaining(budget: number, admitted: number): number
  settings_budget_blockers(day: number, hold: number, out: number, length: number): number
  settings_lease_active(expiry: number, now: number): number
  settings_lease_cap(present: number, cap: number): number
  settings_lease_duration(ttl: number): number
}
