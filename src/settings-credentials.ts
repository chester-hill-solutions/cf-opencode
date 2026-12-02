import { providerCredentialCatalog } from "@chester-hill-solutions/credential-catalog"
import type { Vault } from "@chester-hill-solutions/vault/core"
import { credentialUseResponse } from "./credential-broker"
import { credentialOperations } from "./credential-operations"

/** The Settings-side credential-use route. The value never leaves this object. */
export async function credentialUse(request: Request, vault: Vault | Response, workspaceId: string): Promise<Response> {
  if (vault instanceof Response) return vault
  const text = await request.text()
  if (new TextEncoder().encode(text).byteLength > 300 * 1024) {
    return Response.json({ error: "request is too large" }, { status: 413 })
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return Response.json({ error: "invalid json" }, { status: 400 })
  }
  return credentialUseResponse(value, {
    catalog: Object.values(providerCredentialCatalog),
    operations: credentialOperations,
    read: (key) => vault.getSecret(workspaceId, key),
    fetch: (input, init) => fetch(input, init),
  })
}
