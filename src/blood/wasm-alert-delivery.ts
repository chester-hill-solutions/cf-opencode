/** Wasm export signatures for alert delivery decisions. */
export interface AlertDeliveryWasmExports {
  alert_delivery_constants(input: number, length: number, out: number, outLength: number): number
  alert_delivery_escalates(input: number, length: number, out: number, outLength: number): number
  alert_delivery_route(input: number, length: number, out: number, outLength: number): number
  alert_delivery_payload(input: number, length: number, out: number, outLength: number): number
}
