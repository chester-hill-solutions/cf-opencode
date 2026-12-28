/** Tenant-namespaced conversation keys, including Slack channel:thread pairs. The branch-key rule and percent decoding run in blood/backend/conversation_key.blood. */
import { baseBackend as backend } from "./blood/api-base"

export { KEY_PATTERN } from "./conversation-key-pattern"

/** Reserved names for operator-delegated work. Keep the restriction across cold starts and token rotation. */
export function isBranchConversation(key: string | undefined): boolean {
  return backend.isBranchConversation(key)
}

/** Decode a path segment without letting a malformed escape reach the router. */
export function safeDecode(value: string): string | undefined {
  return backend.safeDecode(value)
}
