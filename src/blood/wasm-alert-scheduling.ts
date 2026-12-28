/** Wasm export signatures for scheduled-alert decision methods. */
export interface AlertSchedulingWasmExports {
  alert_scheduling_constants(input: number, length: number, out: number, outLength: number): number
  alert_scheduling_source_logs(input: number, length: number, out: number, outLength: number): number
  alert_scheduling_check_request(input: number, length: number, out: number, outLength: number): number
  alert_scheduling_escalation_plan(input: number, length: number, out: number, outLength: number): number
  alert_scheduling_escalation_failure_log(input: number, length: number, out: number, outLength: number): number
}
