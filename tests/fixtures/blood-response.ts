import { wasm } from "../../src/blood/runtime"

/** Return fixed JSON through the production Wasm scratch buffer. */
export function response(json: string) {
  const bytes = new TextEncoder().encode(json)
  return (_input: number, _length: number, out: number, capacity: number) => {
    if (bytes.length > capacity) return -1
    new Uint8Array(wasm.memory.buffer, out, bytes.length).set(bytes)
    return bytes.length
  }
}
