/** Tenant-namespaced conversation keys, including Slack channel:thread pairs. The branch-key rule and percent decoding run in blood/backend/conversation_key.blood. */
import { backend } from "./blood/backend"

export const KEY_PATTERN = /^[A-Za-z0-9:.\\_-]{1,256}$/

/** Reserved names for operator-delegated work. Keep the restriction across cold starts and token rotation. */
export function isBranchConversation(key: string | undefined): boolean {
  return backend.isBranchConversation(key)
}

/** Decode a path segment without letting a malformed escape reach the router. */
export function safeDecode(value: string): string | undefined {
  return backend.safeDecode(value)
}
