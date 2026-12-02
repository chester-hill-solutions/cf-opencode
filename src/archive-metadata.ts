/** Pure archive metadata: no key material, so portable summaries can import it. */
export function archiveMetadata(base: Record<string, string>, keyId: string | undefined): Record<string, string> {
  return keyId ? { ...base, keyId } : base
}
