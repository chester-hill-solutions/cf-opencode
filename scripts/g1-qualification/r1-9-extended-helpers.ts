import type { HttpResult } from "./http"
import { asRecord, booleanField, numberField, stringField } from "./runner"

export function denied(result: HttpResult, status: number, code: string): boolean {
  return result.status === status && result.code === code
}

export function bodyText(result: HttpResult): string {
  if (typeof result.text === "string") return result.text
  if (result.json === undefined) return ""
  return JSON.stringify(result.json)
}

/** Build the product preferences update body from a real GET snapshot. */
export function preferenceUpdateBody(view: unknown, workspaceBranch: string): Record<string, unknown> | undefined {
  const record = asRecord(view)
  const version = numberField(record, "version")
  const model = stringField(record, "model")
  const pollSeconds = numberField(record, "pollSeconds")
  const streaming = booleanField(record, "streaming")
  if (version === undefined || model === undefined || pollSeconds === undefined || streaming === undefined) return undefined
  return {
    workspaceRepo: stringField(record, "workspaceRepo") ?? "",
    workspaceBranch,
    model,
    pollSeconds,
    streaming,
    expectedVersion: version,
  }
}

/** Product CSRF failures return 403 with a descriptive error and no stable code. */
export function csrfRefused(result: HttpResult): boolean {
  if (result.status !== 403) return false
  return result.code === "csrf_denied" || /csrf|cross-origin/i.test(bodyText(result))
}

/** Browser conversation scope denial uses the workspace error shape rather than an API-key code. */
export function browserConversationDenied(result: HttpResult): boolean {
  if (result.status !== 403) return false
  const text = bodyText(result)
  return result.code === "conversation_scope_denied" || result.code === "workspace_access_denied" ||
    /workspace access denied|outside this key's scope|conversation_scope_denied/i.test(text)
}

export function sessionBindingDenied(result: HttpResult): boolean {
  if (result.status !== 403) return false
  return /another tenant|session is bound|Agent unavailable|access denied/i.test(bodyText(result))
}

export function providerTenantKeyDenied(result: HttpResult): boolean {
  return result.status === 403 || result.status === 404
}

export function r2PrefixOnly(keys: readonly string[], prefix: string): boolean {
  return keys.every(key => key.startsWith(prefix))
}

export function extendedDocumentedResiduals(input: { hasFaultSeam: boolean }): string[] {
  const residuals = [
    "Provider connection ciphertext-at-rest and per-agent account isolation are not observable through the product HTTP provider route used here; local R1-9 matrix tests cover AgentProviderStore ciphertext. No provider operator route or paid provider call is used.",
    "Per-agent account-seed write/read/injection has no product HTTP surface in this candidate (onboarding snapshot writes only the legacy default key and needs a connected runtime); deployed seed prefix isolation remains residual and is covered locally by R1-9 matrix tests.",
    "Deployed resolver outage probes (absent/missing/errored D1, bindings, Slack/team state) require a separate disposable deployment or injected fault seam; local R1-9 matrix tests cover fail-closed 503 behavior.",
    "Live source-checkpoint creation/restore needs a prepared bound repository workspace and container runtime; this suite verifies foreign-route refusal and R2 prefix stability without creating a checkpoint.",
  ]
  if (input.hasFaultSeam) {
    residuals.push("D1 table-fault and missing-TENANCY variants and representative resolver-outage probes are exercised only through the explicitly offline injected platform fault seam; deployed fault injection remains residual.")
  } else {
    residuals.push("D1 table-fault and missing-TENANCY fault variants require an injectable platform fault seam or a separate disposable deployment variant; not exercised on this deployed target.")
  }
  return residuals
}
