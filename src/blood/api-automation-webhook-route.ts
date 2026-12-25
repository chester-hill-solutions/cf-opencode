import { callJson, wasm } from "./runtime.js"

export interface AutomationWebhookRouteConstants {
  prefix: "/api/automations/webhooks/"
  settingsPath: "/automation-webhook-settings"
  ingestPath: "/automation-webhook-ingest"
  maxBodyBytes: number
  bodyReadTimeoutMs: number
  timestampSkewMs: number
  minMasterBytes: number
  cacheControl: string
  timestampHeader: string
  deliveryHeader: string
  signatureHeader: string
  signingPrefix: string
  conversationOrigin: string
}

export interface AutomationWebhookResponsePlan {
  status: number
  body: unknown
}

export type AutomationWebhookErrorKind =
  | "unauthorized"
  | "unavailable"
  | "tooLarge"
  | "method"
  | "request"
  | "input"
  | "scope"
  | "unsupported"
  | "settings"

export type AutomationWebhookSigningPlan =
  | { ok: true; message: string }
  | { ok: false; error: string }

export interface AutomationWebhookCredentialPathPlan {
  path: string
}

export type AutomationWebhookRouteTokenPlan =
  | { ok: true; bytes: number[] }
  | { ok: false }

export interface AutomationWebhookAgent {
  tenantID: string
  agentID: string
}

export interface AutomationWebhookProof {
  stamp: string
  deliveryID: string
  signature: string
}

export interface AutomationWebhookPayload {
  body: string
  deliveryID: string
  path: string
  timestamp: number
}

export type AutomationWebhookIngressPlan =
  | { kind: "response"; status: number; body: unknown }
  | { kind: "verify" }

export type AutomationWebhookManagementPlan =
  | { kind: "response"; status: number; body: unknown }
  | { kind: "forward"; key: string; path: string; fields: string[] }
  | { kind: "read"; key: string }

export type AutomationWebhookSettingsBodyPlan =
  | { kind: "response"; status: number; body: unknown }
  | { kind: "forward"; path: string; fields: string[] }

export const automationWebhookRouteBackend = {
  automationWebhookRouteConstants(): AutomationWebhookRouteConstants {
    return callJson({}, (p, l, o, ol) => wasm.automation_webhook_route_constants(p, l, o, ol))
  },
  automationWebhookSigningPlan(input: {
    masterBytes: number
    purpose: "route" | "signature"
    path: string | null
  }): AutomationWebhookSigningPlan {
    return callJson(input, (p, l, o, ol) => wasm.automation_webhook_signing_plan(p, l, o, ol))
  },
  automationWebhookCredentialPath(iv: string, body: string): string {
    return callJson<AutomationWebhookCredentialPathPlan>({ iv, body },
      (p, l, o, ol) => wasm.automation_webhook_credential_path(p, l, o, ol)).path
  },
  automationWebhookRouteToken(path: string): AutomationWebhookRouteTokenPlan {
    return callJson({ path }, (p, l, o, ol) => wasm.automation_webhook_route_token(p, l, o, ol))
  },
  automationWebhookSource(key: string | null | undefined, agent: AutomationWebhookAgent | null): boolean {
    return callJson({ key: key ?? null, agent: agent ?? null },
      (p, l, o, ol) => wasm.automation_webhook_source(p, l, o, ol))
  },
  automationWebhookErrorPlan(kind: AutomationWebhookErrorKind): AutomationWebhookResponsePlan {
    return callJson({ kind }, (p, l, o, ol) => wasm.automation_webhook_error_plan(p, l, o, ol))
  },
  automationWebhookIngressPlan(input: {
    method: string
    search: string
    contentType: string | null
    hasMaster: boolean
  }): AutomationWebhookIngressPlan {
    return callJson(input, (p, l, o, ol) => wasm.automation_webhook_ingress_plan(p, l, o, ol))
  },
  automationWebhookProof(input: {
    stamp: string
    deliveryID: string
    signature: string | null
    now: number
  }): AutomationWebhookProof | null {
    return callJson(input, (p, l, o, ol) => wasm.automation_webhook_proof(p, l, o, ol))
  },
  automationWebhookSignaturePrefix(stamp: string, deliveryID: string): string {
    return callJson<string>({ stamp, deliveryID },
      (p, l, o, ol) => wasm.automation_webhook_signature_prefix(p, l, o, ol))
  },
  automationWebhookPayload(input: {
    stamp: string
    deliveryID: string
    path: string
    body: string
  }): AutomationWebhookPayload {
    // Reserve the first field in Blood, then fill it without copying up to 64 KiB through JSON.
    const payload = callJson<AutomationWebhookPayload>({ ...input, body: "" },
      (p, l, o, ol) => wasm.automation_webhook_payload(p, l, o, ol))
    payload.body = input.body
    return payload
  },
  automationWebhookManagementPlan(input: {
    pathname: string
    agent: AutomationWebhookAgent
    method: string
  }): AutomationWebhookManagementPlan {
    return callJson(input, (p, l, o, ol) => wasm.automation_webhook_management_plan(p, l, o, ol))
  },
  automationWebhookSettingsBodyPlan(input: unknown): AutomationWebhookSettingsBodyPlan {
    // Keep opaque JSON (including lone surrogates and deep nesting) in the host.
    return callJson({ input: Boolean(input) },
      (p, l, o, ol) => wasm.automation_webhook_settings_body_plan(p, l, o, ol))
  },
}
