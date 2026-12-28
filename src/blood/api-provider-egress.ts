import { bool, callOut, wasm, writeText } from "./runtime.js"

export interface ProviderEgressWasmExports {
  provider_proxy_model(pointer: number, length: number): number
  provider_proxy_token(prefix: number, hex: number, length: number): number
  provider_egress_config(out: number, length: number): number
  provider_egress_guard(stage: number, fact: number): number
  provider_egress_reply(code: number, out: number, length: number): number
  provider_egress_status(step: number, status: number): number
  provider_egress_grant(conversation: number, model: number, finite: number): number
  provider_egress_active(now: number, expires: number): number
}

export const config: {
  host: "provider.aboiteau"
  path: "/v1/chat/completions"
  id: "aboiteau-proxy"
  ttl: 900000
  url: string
  grantError: string
  json: string
  events: string
  method: string
  cache: string
  redirect: "manual"
  modelError: string
  tokenError: string
  aliasError: string
  providerName: string
  providerPackage: string
  modelName: string
  context: number
  output: number
  prefix: string
} = Object.freeze(JSON.parse(callOut(wasm.provider_egress_config)))

export const Guard = {
  scope: 1, endpoint: 2, method: 3, mime: 4, authorization: 5, body: 6,
  declared: 7, received: 8, decoded: 9, object: 10, model: 11, stream: 12,
  credential: 13, upstream: 14,
} as const

export const providerEgressBackend = {
  validateConfig(model: string, token: string) {
    const name = writeText(`${model}`)
    if (!wasm.provider_proxy_model(name.pointer, name.length)) throw new TypeError(config.modelError)
    const key = `${token}`
    const suffix = key.slice(config.prefix.length)
    if (!wasm.provider_proxy_token(Number(key.startsWith(config.prefix)), Number(/^[0-9a-f]*$/.test(suffix)), suffix.length)) {
      throw new TypeError(config.tokenError)
    }
  },
  grant(conversation: boolean, model: boolean, finite: boolean) {
    return bool(wasm.provider_egress_grant(Number(conversation), Number(model), Number(finite)))
  },
  active(now: number, expires: number) {
    return bool(wasm.provider_egress_active(now, expires))
  },
  guard(stage: typeof Guard[keyof typeof Guard], fact: boolean | number) {
    return wasm.provider_egress_guard(stage, Number(fact))
  },
  reply(code: number): { status: number; error: string } {
    return JSON.parse(callOut((out, length) => wasm.provider_egress_reply(code, out, length)))
  },
  success(response: Response) {
    return bool(wasm.provider_egress_status(1, response.status)) && bool(wasm.provider_egress_status(2, response.status))
  },
  empty(response: Response) {
    return bool(wasm.provider_egress_status(3, response.status)) || bool(wasm.provider_egress_status(4, response.status))
  },
}
