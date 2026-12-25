import { callJson, wasm } from "./runtime.js"

export interface AlertDeliveryConstantsJson {
  url: string
  method: string
  contentType: string
  escalationSeverity: string
  escalationPrefix: string
  noticePrefix: string
}

export type AlertDeliveryRouteJson =
  | { action: "skip" }
  | {
    action: "post"
    url: string
    method: string
    contentType: string
    escalate: boolean
    channel: unknown
  }

export interface AlertDeliveryRouteInput {
  severity?: unknown
  token?: unknown
  alertChannel?: unknown
  escalationChannel?: unknown
}

export interface AlertDeliveryPayloadInput {
  escalate?: unknown
  channel?: unknown
  token?: unknown
  message?: unknown
}

export interface AlertDeliveryPayloadJson {
  authorization: string
  text: string
  body: string
}

export const alertDeliveryBackend = {
  alertDeliveryConstants(): AlertDeliveryConstantsJson {
    return callJson({}, (p, l, o, ol) => wasm.alert_delivery_constants(p, l, o, ol))
  },
  alertDeliveryEscalates(severity: unknown): boolean {
    return callJson({ severity }, (p, l, o, ol) => wasm.alert_delivery_escalates(p, l, o, ol))
  },
  alertDeliveryRoute(input: AlertDeliveryRouteInput): AlertDeliveryRouteJson {
    return callJson(input, (p, l, o, ol) => wasm.alert_delivery_route(p, l, o, ol))
  },
  alertDeliveryPayload(input: AlertDeliveryPayloadInput): AlertDeliveryPayloadJson {
    return callJson(input, (p, l, o, ol) => wasm.alert_delivery_payload(p, l, o, ol))
  },
}
