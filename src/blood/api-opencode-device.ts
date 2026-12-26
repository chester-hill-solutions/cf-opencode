import { credentialSlots, credentialSnapshot, deviceFacts, fields } from "./device-credentials.js"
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
    return callFlag({ entry: deviceFacts(credentialSnapshot(input).entry) }, wasm.opencode_device_is_credential)
  },
  opencodeDeviceCredentialResult(input: { entry: unknown }): OpencodeDeviceCredentialResultJson {
    return callDecodedJson({ entry: deviceFacts(credentialSnapshot(input).entry) }, wasm.opencode_device_credential_result)
  },
  opencodeDeviceRenewPlan(input: {
    snapshot: unknown; now: number; refreshMargin: number
  }): OpencodeDeviceRenewPlanJson {
    const { snapshot, now, refreshMargin } = credentialSnapshot(input)
    const slots = credentialSlots(fields(snapshot).credentials)
    const plan = callJson<OpencodeDeviceRenewPlanJson>({
      snapshot: { credentials: slots.projected }, now, refreshMargin,
    }, wasm.opencode_device_renew_plan)
    if (plan.current !== null) plan.current = slots.restore(plan.current)
    if (plan.request) {
      const body = JSON.parse(plan.request.body)
      body.refresh_token = fields(fields(plan.current).value).refresh ?? null
      plan.request.body = JSON.stringify(body)
    }
    return plan
  },
  opencodeDeviceResponseGate(input: { ok: boolean }): OpencodeDeviceResponseGateJson {
    return callJson(input, (p, l, o, ol) => wasm.opencode_device_response_gate(p, l, o, ol))
  },
  opencodeDeviceToken(input: { value: unknown }): OpencodeDeviceTokenJson {
    const { access_token, refresh_token, expires_in, org_id } = fields(credentialSnapshot(input).value)
    const token = callJson<OpencodeDeviceTokenJson>({ value: {
      access_token: typeof access_token === "string" && access_token ? "a" : "",
      refresh_token: typeof refresh_token === "string" && refresh_token ? "r" : "",
      expires_in: typeof expires_in === "number" ? expires_in : null,
      org_id: org_id === undefined || org_id === null ? null : true,
    } }, wasm.opencode_device_token)
    if (token.ok) {
      token.access = String(access_token)
      token.refresh = String(refresh_token)
      if (token.orgIDPresent) token.orgID = org_id
    }
    return token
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
    const { current, access, refresh, lifetime, orgIDPresent, orgID, now } = credentialSnapshot(input)
    const entry = fields(current)
    const value = fields(entry.value)
    const expected = fields(value.metadata).orgID
    // Preserve scalar equality and the ABI's reference inequality for objects.
    const orgSlot = (id: unknown) => {
      if (typeof id === "string") return id === expected ? "same" : "other"
      return id !== null && typeof id === "object" ? {} : id
    }
    const result = callJson<OpencodeDeviceApplyJson<{ value: { expires: number } }>>({
      current: { value: { metadata: { orgID: orgSlot(expected) } } },
      access: "a", refresh: "r", lifetime, orgIDPresent, orgID: orgSlot(orgID), now,
    }, wasm.opencode_device_apply)
    if (!result.ok) return result
    const { expires } = result.credential.value
    const credential = { ...entry, value: { ...value, access, refresh, expires } }
    return { ...result, credential: credential as TCredential }
  },
}
