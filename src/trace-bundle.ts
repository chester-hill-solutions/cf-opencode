import { base64url, CompactEncrypt, CompactSign, compactVerify, decodeProtectedHeader, importSPKI, type CryptoKey } from "jose"
import { z } from "zod"
import { sha256Hex } from "./control-auth"
import { binding, confirm, current, demand, manifest, maxEvents, proof, timeline, traceContent,
  type TraceAuthority, type TraceProof } from "./trace-policy"

const encoding = new TextEncoder()
const decoding = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
const signatureHeader = { typ: "aboiteau-trace-proof-v1", alg: "ES256" }
const envelope = z.strictObject({
  version: z.literal(1), signature: z.string().max(4096), ciphertext: z.string().max(96_000),
})
type Capture = TraceAuthority & {
  signingKey: CryptoKey
  events: Readonly<z.infer<typeof timeline>>
  dropped?: number
  /** Host-approved text after redaction. Never requested in metadata-only mode. */
  redactedText?(): Promise<string>
}

export const traceLimit = 102_400

export async function protectedTrace<T>(operation: () => Promise<T>) {
  try {
    return await operation()
  } catch {
    // Never expose a crypto, parse, authority or source exception to diagnostics.
    throw new Error("Trace unavailable")
  }
}

function canonical(token: string, parts: number) {
  const values = token.split(".")
  demand(values.length === parts)
  demand(values.every(item => item.length && base64url.encode(base64url.decode(item)) === item))
}

function encryptionHeader(info: z.infer<typeof manifest>) {
  return { alg: "RSA-OAEP-256", enc: "A256GCM", typ: "aboiteau-trace-v1", trace: info }
}

async function capture(source: Capture) {
  const policy = await current(source)
  const [recipient, bound] = await Promise.all([importSPKI(policy.recipientSPKI, "RSA-OAEP-256"), binding(policy)])
  z.object({ name: z.literal("RSA-OAEP"), modulusLength: z.int().min(2048) }).parse(recipient.algorithm)
  demand(Array.isArray(source.events) && source.events.length <= maxEvents)
  const events = timeline.parse(source.events)
  const info = manifest.parse({
    ...bound, version: 1, capturedAt: Date.now(), bundleID: crypto.randomUUID(),
    eventCount: events.length, dropped: source.dropped ?? 0,
  })
  demand(info.expiresAt > info.capturedAt)
  const text = policy.payload === "redacted-text" ? await source.redactedText?.() : undefined
  demand((policy.payload === "redacted-text") === (text !== undefined))
  const bytes = encoding.encode(JSON.stringify(traceContent.parse({ scope: policy.scope, events, text })))
  demand(bytes.byteLength <= 65_536)
  const ciphertext = await new CompactEncrypt(bytes).setProtectedHeader(encryptionHeader(info)).encrypt(recipient)
  const receipt = proof.parse({ ...info, ciphertextSHA256: await sha256Hex(ciphertext) })
  const signature = await new CompactSign(encoding.encode(JSON.stringify(receipt)))
    .setProtectedHeader(signatureHeader).sign(source.signingKey)
  const bundle = JSON.stringify(envelope.parse({ version: 1, signature, ciphertext }))
  // Detect mismatched keys, rotation or revocation while the source was read.
  await checkedTrace(bundle, source)
  return bundle
}

/** Only the customer's public key enters capture. No plaintext persistence. */
export function sealTrace(source: Capture): Promise<string> {
  return protectedTrace(() => capture(source))
}

/** Internal verification shared by offline inspection and the sealing guard. */
export function checkedTrace(bundle: string, authority: TraceAuthority) {
  return protectedTrace(() => inspect(bundle, authority))
}

async function inspect(bundle: string, authority: TraceAuthority) {
  demand(typeof bundle === "string" && bundle.length <= traceLimit)
  const { signature, ciphertext } = envelope.parse(JSON.parse(bundle))
  demand(bundle === JSON.stringify({ version: 1, signature, ciphertext }))
  canonical(signature, 3)
  canonical(ciphertext, 5)
  const policy = await current(authority)
  const key = await importSPKI(policy.signerSPKI, "ES256")
  const verified = await compactVerify(signature, key, { algorithms: ["ES256"] })
  demand(JSON.stringify(verified.protectedHeader) === JSON.stringify(signatureHeader))
  const raw = decoding.decode(verified.payload)
  const receipt = proof.parse(JSON.parse(raw))
  demand(JSON.stringify(receipt) === raw)
  const { ciphertextSHA256, ...info } = receipt
  demand(ciphertextSHA256 === await sha256Hex(ciphertext))
  demand(JSON.stringify(decodeProtectedHeader(ciphertext)) === JSON.stringify(encryptionHeader(info)))
  await confirm(policy, receipt)
  return { ciphertext, receipt }
}

/** Independent verification requires the trusted policy and no decryption key. */
export function verifyTrace(bundle: string, authority: TraceAuthority): Promise<TraceProof> {
  return checkedTrace(bundle, authority).then(result => result.receipt)
}
