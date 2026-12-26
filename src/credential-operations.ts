/**
 * The operations a host permits through the credential broker.
 *
 * The provider catalog says where a credential may be sent. This is the second
 * half of the policy: which method and path on that host the credential may be
 * used for. Reads are allowed because the credential's own provider
 * permissions bound them; writes are named one by one so a conversation that
 * holds a send-only key cannot turn it into a key-management or delete tool.
 *
 * Blood selects this host's providers from the CHS operation catalog.
 * Both the Worker and the standalone broker use the same table.
 */

import { credentialOperationTable } from "./blood/api-credential-broker.js"
import type { CredentialOperation } from "./credential-broker.js"

export const CREDENTIAL_OPERATIONS: Readonly<Record<string, readonly CredentialOperation[]>> = credentialOperationTable()

/** The default policy port: a provider with no entry permits no operations. */
export function credentialOperations(provider: string): readonly CredentialOperation[] {
  return CREDENTIAL_OPERATIONS[provider] ?? []
}
