import { credentialPolicy as policy } from "./blood/api-credential-broker.js"
import type { CredentialAuditEvent } from "./credential-broker"

/**
 * The Settings-side credential audit.
 *
 * One record per attempt: provider, method, pathname, status, duration. No
 * query string, header, body or credential value. The newest 200 records are
 * kept; older ones are pruned on write so the object cannot grow without
 * bound.
 */

const { auditPrefix: PREFIX, keyWidth, defaultHistory } = policy.defaults
const scan = policy.historyLimit(Infinity) + 1

export interface CredentialAuditStorage {
  put(key: string, value: unknown): Promise<void>
  list<T>(options: { prefix: string; limit?: number; reverse?: boolean }): Promise<Map<string, T>>
  delete(key: string): Promise<boolean | void>
}

function auditKey(at: number): string {
  return PREFIX + String(at).padStart(keyWidth, "0") + ":" + crypto.randomUUID()
}

export async function recordCredentialAudit(
  storage: CredentialAuditStorage,
  event: CredentialAuditEvent,
): Promise<void> {
  await storage.put(auditKey(Date.now()), event)
  const keys = await storage.list<CredentialAuditEvent>({ prefix: PREFIX, limit: scan })
  const excess = policy.excess(keys.size)
  if (excess <= 0) return
  const oldest = [...keys.keys()].slice(0, excess)
  await Promise.all(oldest.map((key) => storage.delete(key)))
}

/** The most recent records, newest first. */
export async function recentCredentialAudit(
  storage: CredentialAuditStorage,
  limit = defaultHistory,
): Promise<CredentialAuditEvent[]> {
  const rows = await storage.list<CredentialAuditEvent>({
    prefix: PREFIX,
    limit: policy.historyLimit(limit),
    reverse: true,
  })
  return [...rows.values()]
}
