/** Wasm export signatures for conversation image-selection decisions. */
export interface ImagesWasmExports {
  images_container_instance(out: number, outLength: number): number
  images_instance_profile(input: number, length: number, out: number, outLength: number): number
  images_settings(input: number, length: number, out: number, outLength: number): number
  images_canary(input: number, length: number, out: number, outLength: number): number
  images_start_gate(input: number, length: number, out: number, outLength: number): number
  images_start_plan(input: number, length: number, out: number, outLength: number): number
  images_snapshot_gate(input: number, length: number, out: number, outLength: number): number
  images_snapshot_resume(input: number, length: number, out: number, outLength: number): number
  images_broker_turn(input: number, length: number, out: number, outLength: number): number
  images_prepare_stored(input: number, length: number, out: number, outLength: number): number
  images_prepare_select(input: number, length: number, out: number, outLength: number): number
  images_prepare_fresh_result(input: number, length: number, out: number, outLength: number): number
  images_fresh_container(input: number, length: number, out: number, outLength: number): number
  images_fresh_entry(input: number, length: number, out: number, outLength: number): number
  images_fresh_fetched(input: number, length: number, out: number, outLength: number): number
  images_fresh_state(input: number, length: number, out: number, outLength: number): number
  images_canary_entry(input: number, length: number, out: number, outLength: number): number
  images_canary_fetched(input: number, length: number, out: number, outLength: number): number
  images_canary_state(input: number, length: number, out: number, outLength: number): number
  images_load_variant(input: number, length: number, out: number, outLength: number): number
  images_snapshot_clear(input: number, length: number, out: number, outLength: number): number
  images_snapshot_capture(input: number, length: number, out: number, outLength: number): number
}