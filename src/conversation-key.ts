/** Tenant-namespaced conversation keys, including Slack channel:thread pairs. */
export const KEY_PATTERN = /^[A-Za-z0-9:.\\_-]{1,256}$/

/** Reserved names for operator-delegated work. Keep the restriction across cold starts and token rotation. */
export function isBranchConversation(key: string | undefined): boolean {
  return key !== undefined && /^tenant:[a-z0-9_-]+:agent:[a-z0-9_-]+:branch:/i.test(key)
}

/** Decode a path segment without letting a malformed escape reach the router. */
export function safeDecode(value: string): string | undefined {
  try {
    return decodeURIComponent(value)
  } catch {
    return undefined
  }
}
