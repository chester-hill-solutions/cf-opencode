/**
 * The operations a host permits through the credential broker.
 *
 * The provider catalog says where a credential may be sent. This is the second
 * half of the policy: which method and path on that host the credential may be
 * used for. Reads are allowed because the credential's own provider
 * permissions bound them; writes are named one by one so a conversation that
 * holds a send-only key cannot turn it into a key-management or delete tool.
 *
 * This table is data, not behaviour. The matcher and the refusal live in the
 * portable broker core (`src/credential-broker.ts`), so a standalone host gets
 * the same boundary as the Cloudflare adapter.
 */

import type { CredentialOperation } from "./credential-broker.js"

const READ: CredentialOperation = { method: "GET", path: "*" }

const CLOUDFLARE_WRITES: readonly CredentialOperation[] = [
  // Zone resources: DNS records, zone settings, Workers routes.
  { method: "POST", path: "/client/v4/zones/*" },
  { method: "PUT", path: "/client/v4/zones/*" },
  { method: "PATCH", path: "/client/v4/zones/*" },
  { method: "DELETE", path: "/client/v4/zones/*" },
]

const GITHUB_WRITES: readonly CredentialOperation[] = [
  // Repository resources: issues, pull requests, comments, files, releases.
  // No DELETE, so the token cannot delete a repository or a release.
  { method: "POST", path: "/repos/*" },
  { method: "PUT", path: "/repos/*" },
  { method: "PATCH", path: "/repos/*" },
]

export const CREDENTIAL_OPERATIONS: Readonly<Record<string, readonly CredentialOperation[]>> = {
  resend: [
    READ,
    { method: "POST", path: "/emails" },
    { method: "POST", path: "/emails/batch" },
    { method: "POST", path: "/emails/*/cancel" },
  ],
  cloudflare: [READ, ...CLOUDFLARE_WRITES],
  github: [READ, ...GITHUB_WRITES],
}

/** The default policy port: a provider with no entry permits no operations. */
export function credentialOperations(provider: string): readonly CredentialOperation[] {
  return CREDENTIAL_OPERATIONS[provider] ?? []
}
