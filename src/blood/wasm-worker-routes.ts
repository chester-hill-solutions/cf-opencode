export interface WorkerRoutesWasmExports {
  worker_route_step(operation: number, opLength: number, value: number, length: number,
    count: number, out: number, outLength: number): number
}
