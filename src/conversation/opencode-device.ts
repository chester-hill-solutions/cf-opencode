import type { CredentialEntry } from "@opencode/client"
import { readBoundedJsonResponse } from "../http-json"
import { refreshMargin, type AgentProviderStore, type ProviderSnapshot } from "../agent-provider-store"
import { opencodeDeviceBackend as backend } from "../blood/api-opencode-device"

// Matches @opencode/core 2.6.4, plugin/provider/opencode.
// Device grant policy lives in blood/backend/opencode_device.blood. The native
// SDK resolves credentials only inside a running server; rotating there would
// strand the next cold restore and race sibling workspaces.
export function isDeviceCredential(entry: CredentialEntry): boolean | "" {
  return backend.opencodeDeviceCredentialResult({ entry }).result
}

/** Called only inside the account's serialized mutation queue. No runtime or
 * user-supplied endpoint, redirect, organization switch, or model request. */
export async function renewDevice(store: AgentProviderStore, snapshot: ProviderSnapshot, post: (url: string, init: RequestInit) => Promise<Response> = fetch) {
  const plan = backend.opencodeDeviceRenewPlan({ snapshot, now: Date.now(), refreshMargin })
  if (plan.action === "unchanged") return snapshot
  if (plan.action === "error") throw new Error(plan.error)
  const request = plan.request
  const response = await post(request.url, {
    method: request.method,
    redirect: request.redirect,
    signal: AbortSignal.timeout(request.timeoutMs),
    headers: { "content-type": request.contentType, accept: request.accept },
    body: request.body,
  })
  const gate = backend.opencodeDeviceResponseGate({ ok: response.ok })
  if (gate.action === "error") throw new Error(gate.error)
  const value = await readBoundedJsonResponse(response, request.maxResponseBytes, request.responseTimeoutMs)
  const token = backend.opencodeDeviceToken({ value })
  if (!token.ok) throw new Error(token.error)
  const applied = backend.opencodeDeviceApply<CredentialEntry>({
    current: plan.current,
    access: token.access,
    refresh: token.refresh,
    lifetime: token.lifetime,
    orgIDPresent: token.orgIDPresent,
    orgID: token.orgID,
    now: Date.now(),
  })
  if (!applied.ok) throw new Error(applied.error)
  await store.save(snapshot, "opencode", applied.credential)
  return store.load()
}
