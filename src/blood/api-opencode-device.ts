import { callDecodedJson, callFlag } from "./stored-json.js"
import { callJson, wasm } from "./runtime.js"

export interface OpencodeDeviceCredentialResultJson {
  result: boolean | ""
}

export interface OpencodeDeviceRequestJson {
  url: string
  method: "POST"
  redirect: "error"
  timeoutMs: number
  contentType: string
  accept: string
  body: string
  maxResponseBytes: number
  responseTimeoutMs: number
}

export type OpencodeDeviceRenewPlanJson =
  | { action: "unchanged"; error: ""; current: unknown | null; request: null }
  | { action: "error"; error: string; current: unknown | null; request: null }
  | { action: "request"; error: ""; current: unknown; request: OpencodeDeviceRequestJson }

export type OpencodeDeviceResponseGateJson =
  | { action: "parse"; error: "" }
  | { action: "error"; error: string }

export interface OpencodeDeviceTokenJson {
  ok: boolean
  error: string
  access: string
  refresh: string
  lifetime: number
  orgIDPresent: boolean
  orgID: unknown | null
}

export type OpencodeDeviceApplyJson<TCredential = Record<string, unknown>> =
  | { ok: true; error: ""; credential: TCredential }
  | { ok: false; error: string; credential: null }

export const opencodeDeviceBackend = {
  opencodeDeviceIsCredential(input: { entry: unknown }): boolean {
    return callFlag(input, wasm.opencode_device_is_credential)
  },
  opencodeDeviceCredentialResult(input: { entry: unknown }): OpencodeDeviceCredentialResultJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.opencode_device_credential_result(p, l, o, ol))
  },
  opencodeDeviceRenewPlan(input: {
    snapshot: unknown; now: number; refreshMargin: number
  }): OpencodeDeviceRenewPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.opencode_device_renew_plan(p, l, o, ol))
  },
  opencodeDeviceResponseGate(input: { ok: boolean }): OpencodeDeviceResponseGateJson {
    return callJson(input, (p, l, o, ol) => wasm.opencode_device_response_gate(p, l, o, ol))
  },
  opencodeDeviceToken(input: { value: unknown }): OpencodeDeviceTokenJson {
    return callJson(input, (p, l, o, ol) => wasm.opencode_device_token(p, l, o, ol))
  },
  opencodeDeviceApply<TCredential = Record<string, unknown>>(input: {
    current: unknown
    access: string
    refresh: string
    lifetime: number
    orgIDPresent: boolean
    orgID: unknown
    now: number
  }): OpencodeDeviceApplyJson<TCredential> {
    return callJson(input, (p, l, o, ol) => wasm.opencode_device_apply(p, l, o, ol))
  },
}
