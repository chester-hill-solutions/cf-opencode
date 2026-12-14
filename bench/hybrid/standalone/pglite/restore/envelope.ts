import { createHash, randomBytes } from "node:crypto"
import { decryptBytes, encryptBytes } from "../../../../../src/archive-crypto"
import { capture, recover } from "./restore"

type Observation = ReturnType<typeof capture>
export type Delivery = { archive: Buffer; reference: Buffer; receipts: Buffer; key?: Buffer }

export const guidance = {
  complete: "All acknowledged holds are present. Keep them on hold pending independent outcomes.",
  stale: "Keep the unresolved hold. Verify the external resolution and obtain a newer backup for the missing receipt.",
  backup: "The backup changed or is incomplete. Obtain the original encrypted backup and its independent reference.",
  evidence: "Receipts do not match this backup. Obtain the independently retained evidence for this run.",
  missing: "No recovery key was delivered. Request the matching key through the separate recovery channel.",
  key: "Key authentication failed. Check the recovery key for this backup before another restore.",
  invalid: "The journal failed verification. Keep it offline and reconcile the original receipts.",
}
export type Outcome = keyof typeof guidance
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")
const json = (value: unknown) => Buffer.from(JSON.stringify(value))
const importKey = (raw: Buffer) =>
  crypto.subtle.importKey("raw", new Uint8Array(raw), "AES-GCM", false, ["encrypt", "decrypt"])

// The trusted observer retains the reference outside both the backup and
// receipt paths. Authenticate ALL archive bytes, including the frame header.
export async function seal({ bundle, pin }: Observation): Promise<Delivery> {
  const key = randomBytes(32)
  const archive = Buffer.from(await encryptBytes(bundle.image, await importKey(key)))
  const reference = json({
    version: 1, run: bundle.manifest.run, bytes: archive.length, sha256: digest(archive), pin,
  })
  return { archive, reference, receipts: json([bundle.manifest, bundle.evidence]), key }
}

export function result(outcome: Outcome) {
  return { outcome, dispatchEnabled: false, next: guidance[outcome] }
}

function verifiedEvidence(receipts: Buffer, reference: { run: string; pin: string }) {
  if (digest(receipts) !== reference.pin) return
  const [manifest, evidence] = JSON.parse(receipts.toString())
  if (typeof reference.run !== "string" || manifest.run !== reference.run || evidence.run !== reference.run) return
  return { manifest, evidence }
}

export async function restoreSealed({ archive, reference, receipts, key }: Delivery) {
  const trusted = JSON.parse(reference.toString())
  if (trusted.version !== 1 || trusted.bytes !== archive.length || digest(archive) !== trusted.sha256) {
    return result("backup")
  }
  const verified = verifiedEvidence(receipts, trusted)
  if (!verified) return result("evidence")
  if (!key) return result("missing")
  if (key.length !== 32) return result("key")
  let image: Buffer<ArrayBuffer>
  try {
    image = Buffer.from(await decryptBytes(archive, await importKey(key)))
  } catch {
    return result("key")
  }
  try {
    const report = await recover({ image, ...verified }, trusted.pin)
    return { ...report, ...result(report.missingCount ? "stale" : "complete") }
  } finally {
    image.fill(0)
  }
}

// Build a new synthetic backup and key for each independent delivery.
export const trials = {
  complete: "complete", stale: "stale", "missing-key": "missing", "wrong-key": "key",
  tampered: "backup", truncated: "backup", header: "backup", "swapped-receipts": "evidence",
} as const
export type Trial = keyof typeof trials

export async function prepare(trial: Trial) {
  const parts = await seal(capture(trial !== "complete"))
  if (trial === "missing-key" || trial === "wrong-key") {
    parts.key?.fill(0)
    parts.key = trial === "missing-key" ? undefined : randomBytes(32)
  }
  if (trial === "tampered") parts.archive[32] ^= 1
  if (trial === "header") parts.archive[7] ^= 1
  if (trial === "truncated") parts.archive = parts.archive.subarray(0, -1)
  if (trial === "swapped-receipts") {
    const { manifest, evidence } = capture().bundle
    parts.receipts = json([manifest, evidence])
  }
  return parts
}
