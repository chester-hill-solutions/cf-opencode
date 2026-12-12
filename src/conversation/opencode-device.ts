import type { CredentialEntry } from "@opencode/client"
import { readBoundedJsonResponse } from "../http-json"
import { refreshMargin, type AgentProviderStore, type ProviderSnapshot } from "../agent-provider-store"

// Matches the device grant in @opencode/core 2.4.2, plugin/provider/opencode.
// The native SDK resolves credentials only inside a running server. Rotating
// there would strand the next cold restore and race sibling workspaces.
const consoleServer = "https://opencode.ai/console"

export function isDeviceCredential(entry: CredentialEntry) {
  const { value } = entry
  return entry.integrationID === "opencode" && value.type === "oauth" && value.methodID === "device" &&
    value.metadata?.server === consoleServer && value.access && value.refresh && Number.isSafeInteger(value.expires)
}

function validLifetime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 31_536_000
}

function tokenResponse(value: unknown) {
  const { access_token: access, refresh_token: refresh, expires_in: lifetime, org_id: orgID } = (value ?? {}) as Record<string, unknown>
  if (typeof access !== "string" || !access || typeof refresh !== "string" || !refresh ||
    !validLifetime(lifetime)) {
    throw new Error("invalid device token")
  }
  return { access, refresh, expires: Date.now() + lifetime * 1000, orgID: orgID ?? undefined }
}

/** Called only inside the account's serialized mutation queue. No runtime or
 * user-supplied endpoint, redirect, organization switch, or model request. */
export async function renewDevice(store: AgentProviderStore, snapshot: ProviderSnapshot, post: (url: string, init: RequestInit) => Promise<Response> = fetch) {
  const current = snapshot.credentials.find(entry => entry.integrationID === "opencode")
  if (!current || current.value.type !== "oauth" || current.value.expires > Date.now() + refreshMargin) return snapshot
  if (!isDeviceCredential(current)) throw new Error("unrecognized account")
  const response = await post(consoleServer + "/auth/device/token", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000),
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ grant_type: "refresh_token", client_id: "opencode-cli", refresh_token: current.value.refresh }),
  })
  if (!response.ok) throw new Error("could not renew account")
  const { orgID, ...token } = tokenResponse(await readBoundedJsonResponse(response, 32_768, 5000))
  if (orgID !== undefined && orgID !== current.value.metadata?.orgID) throw new Error("account changed")
  await store.save(snapshot, "opencode", { ...current, value: { ...current.value, ...token } })
  return store.load()
}
