/** Tenant-namespaced conversation keys, including Slack channel:thread pairs. */
export const KEY_PATTERN = /^[A-Za-z0-9:.\\_-]{1,256}$/

/** Decode a path segment without letting a malformed escape reach the router. */
export function safeDecode(value: string): string | undefined {
  try {
    return decodeURIComponent(value)
  } catch {
    return undefined
  }
}
