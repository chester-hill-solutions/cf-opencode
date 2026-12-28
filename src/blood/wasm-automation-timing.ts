/** Wasm export signatures for automation-timing decisions. */
export interface AutomationTimingWasmExports {
  automation_timing_schema(input: number, length: number, out: number, outLength: number): number
  automation_timing_normalize_cron(input: number, length: number, out: number, outLength: number): number
  automation_timing_cadence(input: number, length: number, out: number, outLength: number): number
  automation_timing_same_schedule(input: number, length: number, out: number, outLength: number): number
  automation_timing_saved_rule_plan(input: number, length: number, out: number, outLength: number): number
  automation_timing_preview_plan(input: number, length: number, out: number, outLength: number): number
  automation_timing_preview_project(input: number, length: number, out: number, outLength: number): number
}
