import { providerCredentialCatalog, type ProviderCredentialDescriptor } from "@chester-hill-solutions/credential-catalog"
import type { Vault } from "@chester-hill-solutions/vault/core"
import { CredentialUseError, useCredential } from "../../../src/credential-broker.ts"
import { credentialOperations } from "../../../src/credential-operations.ts"
import { credentialUseRequest, credentialUseSpec } from "../agent-capabilities/credential-use-spec.ts"
import type { CredentialAudit } from "../../../src/credential-broker.ts"

/**
 * The standalone adapter for the host-neutral broker core.
 *
 * The Cloudflare Settings Durable Object and this local vault both implement
 * the same ports: a catalog, an operation policy, a `provider:<id>:<field>`
 * reader and `fetch`.
 */

const CATALOG: readonly ProviderCredentialDescriptor[] = Object.values(providerCredentialCatalog)

export function credentialTool(
  local: { vault: Pick<Vault, "getSecret">; workspaceId: string },
  fetcher: (input: Request | string | URL, init?: RequestInit) => Promise<Response> = fetch,
  audit?: CredentialAudit,
) {
  return credentialUseSpec(async (input) => {
    try {
      const result = await useCredential(credentialUseRequest(input), {
        catalog: CATALOG,
        operations: credentialOperations,
        ...(audit ? { audit } : {}),
        read: (key) => local.vault.getSecret(local.workspaceId, key),
        fetch: fetcher,
      })
      return `HTTP ${result.status} (${result.contentType})\n${result.body}`
    } catch (error) {
      throw new Error(error instanceof CredentialUseError ? error.message : "Credential use failed.")
    }
  })
}
