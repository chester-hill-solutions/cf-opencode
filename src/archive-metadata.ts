import { checkpointsBackend } from "./blood/api-checkpoints"

// Only presence affects the checkpoint projection. Cache both plans without
// copying arbitrary metadata, key IDs or getters into the Wasm input.
const stampKey = ["", "id"].map(keyId =>
  Object.hasOwn(checkpointsBackend.checkpointsArchiveMetadata({ encrypted: true, keyId }).customMetadata, "keyId"))

export function archiveMetadata(base: Record<string, string>, keyId: string | undefined): Record<string, string> {
  return stampKey[Number(Boolean(keyId))] ? { ...base, keyId: keyId as string } : base
}
