import { bool, codePointLength, callOut, wasm, writeText } from "./runtime.js"

export interface ChannelRoutesWasmExports {
  provider_message_policy(out: number, length: number): number
  provider_assistant_valid(content: number, calls: number): number
  provider_request_options(modelPoints: number, supplied: number, tokens: number): number
  provider_request_refusals(out: number, length: number): number
  channel_broker_id(p: number, length: number): number
  channel_request_gate(limited: number, query: number): 0 | 1 | 2
  channel_parse_gate(json: number, length: number, limit: number): 0 | 1 | 2
  channel_parse_error(size: number): 2 | 3
  channel_key_shape(length: number, maximum: number, printable: number): number
  channel_empty_arguments(object: number, fields: number): number
  channel_should_wait(background: number, pending: number): number
  channel_poll(aborted: number, now: number, deadline: number): number
  channel_timeout(keyed: number): 1 | 2
  channel_route(p: number, length: number): 0 | 1 | 2 | 3
  channel_retained(p: number, length: number): 0 | 1 | 2
  channel_json_media(p: number, length: number): number
  channel_delivery(budget: number, background: number, chatAction: number): 0 | 1 | 2
  channel_wait(p: number, length: number): number
  channel_ingress(status: number): 0 | 1 | 2
  channel_error_type(status: number): 0 | 1 | 2 | 3
  channel_route_defaults(out: number, length: number): number
}

// Literal types retain the public schema discriminants. Only public Blood
// output is cached here; neither identifiers nor message text enter this ABI.
interface MessagePolicy {
  name: string
  callID: string
  roles: ["developer", "system", "assistant", "user"]
  chatRoles: ["developer", "system", "user"]
  choices: ["none", "auto", "required"]
  statuses: ["completed", "incomplete"]
  formats: ["text", "json_object"]
  assistant: "assistant"
  tool: "tool"
  parameters: "object"
  function: "function"
  message: "message"
  call: "function_call"
  result: "function_call_output"
  chatText: "text"
  inputText: "input_text"
  outputText: "output_text"
  textMax: number
  idMin: number
  idMax: number
  partsMin: number
  partsMax: number
  messagesMin: number
  messagesMax: number
  toolsMax: number
  callsMax: number
  stream: boolean
  background: boolean
  chatStore: false
  responseStore: boolean
  completions: 1
  include: "reasoning.encrypted_content"
  includeMax: number
  truncation: "disabled"
}

export const messagePolicy: MessagePolicy = JSON.parse(callOut(wasm.provider_message_policy))

export function assistantValid(content: boolean, calls: boolean) {
  return bool(wasm.provider_assistant_valid(+content, +calls))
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
  pathPattern: string
  keyPattern: string
  sizeMarker: string
  responsePath: string
  cancelSuffix: string
  modelsPath: string
  modelObject: string
  listObject: string
  owner: string
  scopeError: string
  initialStatus: "queued"
  budgetCode: string
  actionCode: string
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
const requestFailures = [undefined, "limit", "query"] as const
const parseFailures = [undefined, "media", "tooLarge", "json"] as const
const pollActions = ["poll", "retry", "duplicate"] as const
const keyPattern = new RegExp(defaults.keyPattern)

function pending(status: string) {
  return bool(read(status, wasm.channel_wait))
}

// Keep later getters and the clock untouched when an earlier decision is final.
function waitAction(record: { status: string }, wait: {
  input: { background: boolean }; signal: { aborted: boolean }; deadline: number; keyed: boolean
}) {
  const background = !!wait.input.background
  if (!bool(wasm.channel_should_wait(+background, +(!background && pending(record.status))))) return "deliver"
  const aborted = !!wait.signal.aborted
  const now = aborted ? 0 : Date.now()
  const deadline = aborted ? 0 : wait.deadline
  if (bool(wasm.channel_poll(+aborted, now, deadline))) return "poll"
  return pollActions[wasm.channel_timeout(+wait.keyed)]
}

function parseGate(request: Request) {
  const media = bool(read(request.headers.get("content-type") ?? "", wasm.channel_json_media))
  const length = media ? Number(request.headers.get("content-length")) : 0
  return parseFailures[wasm.channel_parse_gate(+media, length, defaults.limit)]
}

function emptyArguments(value: unknown) {
  const object = value !== null && typeof value === "object" && !Array.isArray(value)
  return bool(wasm.channel_empty_arguments(+object, object ? Object.keys(value).length : 0))
}

export const channelRoutes = {
  ingressFailure(response: Response) {
    // Preserve both status reads, including when a getter changes between them.
    if (ingress[wasm.channel_ingress(response.status)] === "tooLarge") return "tooLarge"
    return ingress[wasm.channel_ingress(response.status)] === "timeout" ? "timeout" : "body"
  },
  modelRoute(path: string, grant: { alias: string }) {
    if (path === defaults.modelsPath) return "list"
    return path === defaults.modelsPath + "/" + grant.alias ? "model" : "missing"
  },
  waitAction,
  parseGate,
  emptyArguments,
  requestGate: (limited: boolean, query: boolean) => requestFailures[wasm.channel_request_gate(+limited, +query)],
  parseError: (error: unknown) => parseFailures[wasm.channel_parse_error(
    +!!(error instanceof Error && error.message.includes(defaults.sizeMarker)))],
  validKey(key: string) {
    const length = key.length
    const printable = !wasm.body_exceeds_limit(length, defaults.maxKey) && keyPattern.test(key)
    return bool(wasm.channel_key_shape(length, defaults.maxKey, +printable))
  },
  retainedRequest(path: string, request: Request) {
    const action = retained[read(path, wasm.channel_retained)]
    if (!action || request.method !== defaults.methods[action]) return
    return action
  },
  retainedId(path: string, action: "get" | "cancel") {
    return path.slice(defaults.responsePath.length, action === "cancel" ? -defaults.cancelSuffix.length : undefined)
  },
  defaults,
  delivery: (budget: boolean, background: boolean, chatAction: boolean) =>
    defaults.delivery[wasm.channel_delivery(+budget, +background, +chatAction)],
  brokerId: (suffix: string) => suffix.slice(0, read(suffix, wasm.channel_broker_id)),
  route: (operation: string) => routes[read(operation, wasm.channel_route)],
  retained: (path: string) => retained[read(path, wasm.channel_retained)],
  jsonMedia: (mime: string) => bool(read(mime, wasm.channel_json_media)),
  pending,
  ingress: (status: number) => ingress[wasm.channel_ingress(status)],
  errorType: (status: number) => errors[wasm.channel_error_type(status)],
}
