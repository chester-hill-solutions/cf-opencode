import { bool, codePointLength, callOut, wasm, writeText } from "./runtime.js"

export interface ChannelRoutesWasmExports {
  provider_request_options(modelPoints: number, supplied: number, tokens: number): number
  provider_request_refusals(out: number, length: number): number
  channel_broker_id(p: number, length: number): number
  channel_route(p: number, length: number): 0 | 1 | 2 | 3
  channel_retained(p: number, length: number): 0 | 1 | 2
  channel_json_media(p: number, length: number): number
  channel_delivery(budget: number, background: number, chatAction: number): 0 | 1 | 2
  channel_wait(p: number, length: number): number
  channel_ingress(status: number): 0 | 1 | 2
  channel_error_type(status: number): 0 | 1 | 2 | 3
  channel_route_defaults(out: number, length: number): number
}

type Refusal = [number, string, string]
export const requestRefusals: { invalid: Refusal; normalized: Refusal } = JSON.parse(callOut(wasm.provider_request_refusals))
export function requestOptions(model: string, first?: number, second?: number) {
  const supplied = Number(first !== undefined) + Number(second !== undefined)
  return bool(wasm.provider_request_options(codePointLength(model), supplied, first ?? second ?? 0))
}

type Failure = "missing" | "tooLarge" | "timeout" | "body" | "query" | "arguments" | "json" | "media"
  | "key" | "limit" | "unavailable" | "retry" | "duplicate"
interface Defaults {
  brokerPrefix: string
  missingBroker: string
  invalidBroker: string
  limit: number
  emptyLimit: number
  bodyMs: number
  pollMs: number
  waitMs: number
  maxKey: number
  delivery: [null, [number, string], [number, string]]
  prefix: { chat: string; responses: string }
  methods: { get: string; cancel: string }
  errors: Record<Failure, [number, string, string]>
}

function read<T extends number>(text: string, invoke: (p: number, length: number) => T): T {
  const { pointer, length } = writeText(text)
  return invoke(pointer, length)
}

const routes = ["retained", "models", "chat", "responses"] as const
const retained = [undefined, "get", "cancel"] as const
const ingress = ["body", "tooLarge", "timeout"] as const
const errors = ["invalid_request_error", "authentication_error", "rate_limit_error", "server_error"] as const
const defaults = JSON.parse(callOut(wasm.channel_route_defaults)) as Defaults
export const channelRoutes = {
  defaults,
  delivery: (budget: boolean, background: boolean, chatAction: boolean) =>
    defaults.delivery[wasm.channel_delivery(+budget, +background, +chatAction)],
  brokerId: (suffix: string) => suffix.slice(0, read(suffix, wasm.channel_broker_id)),
  route: (operation: string) => routes[read(operation, wasm.channel_route)],
  retained: (path: string) => retained[read(path, wasm.channel_retained)],
  jsonMedia: (mime: string) => bool(read(mime, wasm.channel_json_media)),
  pending: (status: string) => bool(read(status, wasm.channel_wait)),
  ingress: (status: number) => ingress[wasm.channel_ingress(status)],
  errorType: (status: number) => errors[wasm.channel_error_type(status)],
}
