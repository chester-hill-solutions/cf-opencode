/** Wasm export signatures for conversation budget reservation decisions. */
export interface BudgetReservationWasmExports {
  budget_reservation_acquire_plan(input: number, length: number, out: number, outLength: number): number
  budget_reservation_acquire_response(input: number, length: number, out: number, outLength: number): number
  budget_reservation_acquire_saved(input: number, length: number, out: number, outLength: number): number
  budget_reservation_mark_dispatched_plan(input: number, length: number, out: number, outLength: number): number
  budget_reservation_mark_dispatched_observe(input: number, length: number, out: number, outLength: number): number
  budget_reservation_release_plan(input: number, length: number, out: number, outLength: number): number
  budget_reservation_release_response(input: number, length: number, out: number, outLength: number): number
}
