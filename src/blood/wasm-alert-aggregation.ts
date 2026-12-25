/** Wasm export signatures for alert source-aggregation decisions. */
export interface AlertAggregationWasmExports {
  alert_aggregation_constants(out: number, outLength: number): number
  alert_source_limit(input: number, length: number, out: number, outLength: number): number
  alert_source_limit_message(input: number, length: number, out: number, outLength: number): number
  alert_source_response_error(input: number, length: number, out: number, outLength: number): number
  alert_source_values(input: number, length: number, out: number, outLength: number): number
  alert_source_legacy_sources(input: number, length: number, out: number, outLength: number): number
  alert_source_concurrency(input: number, length: number, out: number, outLength: number): number
  alert_source_aggregate(input: number, length: number, out: number, outLength: number): number
}
