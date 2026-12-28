/** Wasm export signatures for recycle-route decisions. */
export interface RecycleRouteWasmExports {
  recycle_route_plan(input: number, length: number, out: number, outLength: number): number
}
