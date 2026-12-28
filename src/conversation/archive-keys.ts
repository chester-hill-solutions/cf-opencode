import { deriveWorkspaceKey } from "@chester-hill-solutions/vault/core"
import type { ArchivePolicyEnv } from "../archive-policy"
import { archiveKeysBackend as backend } from "../blood/api-archive-keys"
import { archiveKeyId } from "../vault"

/**
 * Archive keys by identity, so the master secret can be rotated without
 * orphaning retained checkpoints.
 *
 * A stored archive records the *fingerprint* of the key that sealed it. Rotation
 * sets the new secret as `VAULT_MASTER_KEY` and keeps the old one in
 * `VAULT_MASTER_KEY_PREVIOUS` until no archive still names it. Reading selects a
 * key by identity instead of trial-decrypting a stream, because a failed AES-GCM
 * frame aborts the stream rather than rewinding it.
 */

export interface ArchiveKey {
  id: string
  key: CryptoKey
}

export interface ArchiveKeyRing {
  active: ArchiveKey
  previous: ArchiveKey[]
}

/** Archive custom metadata: the base fields plus the key identity when known. */
/** Active secret first, then the retained ones, without duplicates. */
export function configuredMasters(env: ArchivePolicyEnv): string[] {
  return backend.archiveConfiguredMasters({
    master: env.VAULT_MASTER_KEY ?? "",
    previous: env.VAULT_MASTER_KEY_PREVIOUS ?? "",
  })
}

/**
 * Select the key that can read an archive.
 *
 * An archive written before key ids carries none, and guessing is not safe on a
 * stream: with exactly one configured secret it is unambiguous, with more than
 * one it is refused rather than silently failing mid-frame.
 */
export function selectArchiveKey(ring: ArchiveKeyRing, keyId: string | undefined): ArchiveKey {
  const keys = [ring.active, ...ring.previous]
  const decision = backend.archiveSelectKey({
    ids: keys.map((entry) => entry.id),
    keyId: keyId ?? "",
  })
  if (!decision.ok) throw new Error(decision.error)
  const selected = keys[decision.index]
  if (!selected) throw new Error("archive key selection is out of range")
  return selected
}

export async function archiveKeyRing(env: ArchivePolicyEnv, workspaceID: string): Promise<ArchiveKeyRing> {
  const plan = backend.archiveKeyRingPlan({
    master: env.VAULT_MASTER_KEY ?? "",
    previous: env.VAULT_MASTER_KEY_PREVIOUS ?? "",
  })
  if (!plan.ok) throw new Error(plan.error)
  const derived = await Promise.all(plan.masters.map(async (master) => ({
    id: await archiveKeyId(master, workspaceID),
    key: await deriveWorkspaceKey(master, workspaceID),
  })))
  const [active, ...previous] = derived
  if (!active) throw new Error("no archive master key is configured")
  return { active, previous }
}
