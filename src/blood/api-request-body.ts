import { callOut, wasm, writeText } from "./runtime.js"

export type BodyReply = [number, string]
export const bodyPolicy: {
  timeout: number
  cache: string
  large: [413, "request body too large"]
  timeoutReply: BodyReply
  invalid: BodyReply
  missing: string
  size: string
  deadline: string
  json: ["", "invalid json", "body must be an object"]
} = JSON.parse(callOut(wasm.body_read_layout))

export const maxJsonBytes = wasm.max_json_bytes

export function requestBodyLimit(path: string): number {
  const input = writeText(path)
  return wasm.request_body_limit(input.pointer, input.length)
}

export const exceedsLimit = wasm.body_exceeds_limit

export function objectResult(status: number, parsed: boolean, value?: unknown) {
  const object = value !== null && typeof value === "object" && !Array.isArray(value)
  const code = wasm.body_json_result(status, Number(parsed), Number(object))
  if (!code) return { ok: true, value: value as Record<string, unknown> } as const
  const error = code === 3 ? bodyPolicy.large[1] : bodyPolicy.json[code as 1 | 2]
  return { ok: false, error } as const
}
