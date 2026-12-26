import { credentialPolicy as policy } from "./blood/api-credential-broker.js"
import { providerCredentialCatalog } from "@chester-hill-solutions/credential-catalog"
import type { Vault } from "@chester-hill-solutions/vault/core"
import { credentialUseResponse, type CredentialAudit, type CredentialAuditEvent } from "./credential-broker"
import { recordCredentialAudit, type CredentialAuditStorage } from "./settings-credential-audit"
import { credentialOperations } from "./credential-operations"
import { decideSecretRead } from "./secret-read-policy"
import { vaultSecretResponse } from "./vault-access"
import { githubConsentMode, githubConsentPausedResponse, requestUsesGithubCredential, type GithubConsentEnv } from "./github-consent-mode"

function refusal(reason: keyof typeof policy.defaults.routeErrors) {
  const [status, error] = policy.defaults.routeErrors[reason]
  return Response.json({ error }, { status })
}

interface AuditSink {
  storage: CredentialAuditStorage
  waitUntil(task: Promise<unknown>): void
}

/** The Settings-side credential-use route. The value never leaves this object. */
export async function credentialUse(
  request: Request,
  vault: Vault | Response,
  workspaceId: string,
  state?: AuditSink,
): Promise<Response> {
  if (vault instanceof Response) return vault
  const text = await request.text()
  if (new TextEncoder().encode(text).byteLength > policy.defaults.envelope) {
    return refusal("large")
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return refusal("json")
  }
  const audit: CredentialAudit | undefined = state
    ? (event: CredentialAuditEvent) => { state.waitUntil(recordCredentialAudit(state.storage, event)) }
    : undefined
  return credentialUseResponse(value, {
    catalog: Object.values(providerCredentialCatalog),
    operations: credentialOperations,
    read: (key) => vault.getSecret(workspaceId, key),
    fetch: (input, init) => fetch(input, init),
    ...(audit ? { audit } : {}),
  })
}

/** Optional pilot/containment gate before the legacy provider credential broker. */
export async function credentialUseForSettings(input: {
  request: Request
  vault: () => Vault | Response
  workspaceId: string
  state?: AuditSink
  env: GithubConsentEnv
}): Promise<Response> {
  const mode = githubConsentMode(input.env)
  if (mode !== "off" && await requestUsesGithubCredential(input.request)) {
    if (mode === "paused") return githubConsentPausedResponse("Generic GitHub credential use is paused by the operator.")
    return Response.json({
      error: "Use the approved GitHub repository inspection flow instead of generic credential use.",
      code: "pilot_consent_required",
    }, { status: 403, headers: { "cache-control": "private, no-store" } })
  }
  return credentialUse(input.request, input.vault(), input.workspaceId, input.state)
}

/** Decide before obtaining the vault so refused names cannot trigger decryption. */
export async function readNamedSecret(request: Request, workspaceId: string, vaultOrError: () => Vault | Response): Promise<Response> {
  const body = (await request.json()) as { key?: string }
  const decision = decideSecretRead(body.key)
  if (!decision.allowed) return refusal("name")
  const vault = vaultOrError()
  if (vault instanceof Response) return vault
  return vaultSecretResponse(vault, workspaceId, decision.key)
}
