import { constants } from "node:fs"
import { open, realpath, stat } from "node:fs/promises"
import { createHash, createPrivateKey, createPublicKey, type KeyObject } from "node:crypto"
import { basename, dirname, join, resolve, sep } from "node:path"
import { base64url, CompactSign, compactVerify, importPKCS8, importSPKI } from "jose"
import { z } from "zod"

export const attestationType = "aboiteau-release-attestation-v1"

const hex64 = z.string().regex(/^[0-9a-f]{64}$/)
const iso = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  .refine(value => !Number.isNaN(Date.parse(value)))
const publicKeyPem = z.string().min(1).max(2048)
  .regex(/^-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=\n]+\n-----END PUBLIC KEY-----\n?$/)

const signatureSchema = z.strictObject({
  schemaVersion: z.literal(1),
  algorithm: z.literal("ES256"),
  keyId: hex64,
  issuedAt: iso,
  subjectDigest: hex64,
  signature: z.string().regex(/^[A-Za-z0-9_-]{80,128}$/),
})

const trustKeySchema = z.strictObject({
  keyId: hex64,
  algorithm: z.literal("ES256"),
  publicKey: publicKeyPem,
  status: z.enum(["active", "revoked"]),
  notBefore: iso,
  notAfter: iso,
})

const trustSchema = z.strictObject({
  schemaVersion: z.literal(1),
  keys: z.array(trustKeySchema).min(1).max(8),
})

export type ReleaseSignature = z.infer<typeof signatureSchema>
export type ReleaseTrustKey = z.infer<typeof trustKeySchema>
export type ReleaseTrust = z.infer<typeof trustSchema>
export type VerifiedReleaseSignature = {
  keyId: string
  algorithm: "ES256"
  issuedAt: string
  subjectDigest: string
  notBefore: string
  notAfter: string
}

function refused(reason: string): never {
  throw new Error("Release attestation refused: " + reason)
}

function schemaRefusal(error: z.ZodError, label: "signature" | "trust"): never {
  const paths = new Set(error.issues.map(issue => issue.path[0]))
  const codes = new Set(error.issues.map(issue => issue.code))
  if (paths.has("schemaVersion")) refused(`unsupported ${label} schema version`)
  if (paths.has("algorithm")) refused("unsupported algorithm")
  if (codes.has("unrecognized_keys")) refused(`unknown ${label} field`)
  refused(`invalid ${label} schema`)
}

export function validateReleaseSignature(value: unknown): ReleaseSignature {
  const result = signatureSchema.safeParse(value)
  if (!result.success) schemaRefusal(result.error, "signature")
  return result.data
}

function checkedPublicKey(publicKey: string): KeyObject {
  let key: KeyObject
  try { key = createPublicKey(publicKey) }
  catch { refused("invalid trust public key") }
  if (key.asymmetricKeyType !== "ec" || !["prime256v1", "P-256"].includes(key.asymmetricKeyDetails?.namedCurve ?? "")) {
    refused("trust public key must be ES256")
  }
  return key
}

export function spkiKeyId(publicKey: string) {
  const key = checkedPublicKey(publicKey)
  const der = key.export({ type: "spki", format: "der" })
  return createHash("sha256").update(der).digest("hex")
}

export function validateReleaseTrust(value: unknown): ReleaseTrust {
  const result = trustSchema.safeParse(value)
  if (!result.success) schemaRefusal(result.error, "trust")
  const trust = result.data
  const seen = new Set<string>()
  for (const key of trust.keys) {
    if (seen.has(key.keyId)) refused("duplicate trust key id")
    seen.add(key.keyId)
    if (Date.parse(key.notBefore) >= Date.parse(key.notAfter)) refused("trust key validity window")
    if (spkiKeyId(key.publicKey) !== key.keyId) refused("trust key id mismatch")
  }
  return trust
}

function sha256(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex")
}

function protectedHeader(signature: ReleaseSignature) {
  return { alg: "ES256", typ: attestationType, kid: signature.keyId, iat: signature.issuedAt, sub: signature.subjectDigest }
}

function encodedHeader(signature: ReleaseSignature) {
  return base64url.encode(new TextEncoder().encode(JSON.stringify(protectedHeader(signature))))
}

function canonical(part: string | undefined) {
  if (!part) return false
  try { return base64url.encode(base64url.decode(part)) === part }
  catch { return false }
}

function signingKey(privateKeyPem: string) {
  if (!privateKeyPem.startsWith("-----BEGIN PRIVATE KEY-----")) refused("PKCS#8 private key required")
  try {
    const keyObject = createPrivateKey(privateKeyPem)
    if (!isEs256(keyObject)) refused("private signing key must be ES256")
    return keyObject
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Release attestation refused:")) throw error
    refused("invalid private signing key")
  }
}

function isEs256(key: KeyObject) {
  return key.asymmetricKeyType === "ec" && ["prime256v1", "P-256"].includes(key.asymmetricKeyDetails?.namedCurve ?? "")
}

async function signCompact(bytes: Uint8Array, keyObject: KeyObject, signature: ReleaseSignature) {
  let cryptoKey: Awaited<ReturnType<typeof importPKCS8>>
  try { cryptoKey = await importPKCS8(keyObject.export({ type: "pkcs8", format: "pem" }).toString(), "ES256") }
  catch { refused("invalid private signing key") }
  let token: string
  try {
    token = await new CompactSign(bytes).setProtectedHeader(protectedHeader(signature)).sign(cryptoKey)
  } catch { refused("signing failed") }
  const parts = token.split(".")
  const segment = parts[2]
  if (parts.length !== 3 || !canonical(segment) || parts[0] !== encodedHeader(signature)) refused("signing failed")
  return segment
}

export async function signReleaseAttestation(options: {
  manifestBytes: Uint8Array
  privateKeyPem: string
  issuedAt?: string
  now?: number
}): Promise<ReleaseSignature> {
  const bytes = new Uint8Array(options.manifestBytes)
  if (bytes.byteLength === 0 || bytes.byteLength > 1024 * 1024) refused("invalid manifest size")
  const keyObject = signingKey(options.privateKeyPem)
  const publicPem = createPublicKey(keyObject).export({ type: "spki", format: "pem" }).toString()
  const signature = {
    schemaVersion: 1 as const, algorithm: "ES256" as const, keyId: spkiKeyId(publicPem),
    issuedAt: options.issuedAt ?? new Date(options.now ?? Date.now()).toISOString(),
    subjectDigest: sha256(bytes), signature: "",
  }
  return validateReleaseSignature({ ...signature, signature: await signCompact(bytes, keyObject, signature) })
}

function activeTrustKey(trust: ReleaseTrust, signature: ReleaseSignature, now: number) {
  const issuedAt = Date.parse(signature.issuedAt)
  if (issuedAt > now + 5 * 60_000) refused("signature issued in future")
  const trusted = trust.keys.find(key => key.keyId === signature.keyId)
  if (!trusted) refused("unknown trust key")
  if (trusted.status !== "active") refused("revoked trust key")
  const notBefore = Date.parse(trusted.notBefore)
  const notAfter = Date.parse(trusted.notAfter)
  if (now < notBefore) refused("trust key not yet valid")
  if (now > notAfter) refused("trust key expired")
  if (issuedAt < notBefore || issuedAt > notAfter) refused("signature outside key validity")
  return trusted
}

async function verifyCompact(bytes: Uint8Array, signature: ReleaseSignature, trusted: ReleaseTrustKey) {
  if (!canonical(signature.signature)) refused("non-canonical signature encoding")
  const header = protectedHeader(signature)
  const token = `${encodedHeader(signature)}.${base64url.encode(bytes)}.${signature.signature}`
  let verified: Awaited<ReturnType<typeof compactVerify>>
  try {
    const publicKey = await importSPKI(trusted.publicKey, "ES256")
    verified = await compactVerify(token, publicKey, { algorithms: ["ES256"] })
  } catch { refused("signature mismatch") }
  if (JSON.stringify(verified.protectedHeader) !== JSON.stringify(header) ||
    sha256(new Uint8Array(verified.payload)) !== signature.subjectDigest) refused("signature mismatch")
}

export async function verifyReleaseSignature(options: {
  manifestBytes: Uint8Array
  signature: unknown
  trust: unknown
  now?: number
}): Promise<VerifiedReleaseSignature> {
  const signature = validateReleaseSignature(options.signature)
  const trust = validateReleaseTrust(options.trust)
  const bytes = new Uint8Array(options.manifestBytes)
  if (signature.subjectDigest !== sha256(bytes)) refused("subject digest mismatch")
  const trusted = activeTrustKey(trust, signature, options.now ?? Date.now())
  await verifyCompact(bytes, signature, trusted)
  return {
    keyId: trusted.keyId, algorithm: "ES256", issuedAt: signature.issuedAt, subjectDigest: signature.subjectDigest,
    notBefore: trusted.notBefore, notAfter: trusted.notAfter,
  }
}

function readableFile(info: Awaited<ReturnType<Awaited<ReturnType<typeof open>>["stat"]>>,
  maxBytes: number, kind: "sidecar" | "key-file") {
  const uid = process.getuid?.()
  const ownerOk = kind === "sidecar" ? (info.uid === uid || info.uid === 0) : info.uid === uid
  const mode = Number(info.mode)
  const modeOk = kind === "key-file" ? (mode & 0o7777) === 0o600 : (mode & 0o022) === 0
  return info.isFile() && info.nlink === 1 && ownerOk && modeOk && info.size > 0 && info.size <= maxBytes
}

async function readBounded(path: string, maxBytes: number, kind: "sidecar" | "key-file") {
  const label = kind === "key-file" ? "Signing key file must be a regular single-link 0600 file" : "Invalid release sidecar"
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  let file: Awaited<ReturnType<typeof open>>
  try { file = await open(path, flags) }
  catch { throw new Error(label) }
  try {
    const info = await file.stat()
    if (!readableFile(info, maxBytes, kind)) throw new Error(label)
    const bytes = Buffer.alloc(maxBytes + 1)
    const { bytesRead } = await file.read(bytes)
    if (bytesRead !== info.size || (await file.stat()).size !== info.size) throw new Error(label)
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, bytesRead))
  } catch (error) {
    if (error instanceof Error && error.message === label) throw error
    throw new Error(label)
  } finally { await file.close() }
}

export async function readSignatureFile(path: string): Promise<unknown> {
  const raw = await readBounded(path, 32 * 1024, "sidecar")
  try { return JSON.parse(raw) }
  catch { throw new Error("Invalid release sidecar") }
}

export async function readTrustFile(path: string): Promise<unknown> {
  const raw = await readBounded(path, 16 * 1024, "sidecar")
  try { return JSON.parse(raw) }
  catch { throw new Error("Invalid release sidecar") }
}

export async function readPrivateKeyFile(path: string) {
  return readBounded(path, 8192, "key-file")
}

function inside(root: string, candidate: string) {
  return candidate === root || candidate.startsWith(root.endsWith(sep) ? root : root + sep)
}

async function realDirectory(path: string) {
  try {
    const real = await realpath(path)
    if (!(await stat(real)).isDirectory()) return undefined
    return real
  } catch { return undefined }
}

/** Resolve symlinked parents and aliases before enforcing bundle-sidecar separation. */
export async function assertOutsideBundle(bundleDir: string, candidatePath: string,
  role: "key" | "signature" | "trust" = "signature") {
  const bundle = await realDirectory(resolve(bundleDir))
  if (!bundle) refused("bundle directory unavailable")
  const candidate = resolve(candidatePath)
  const realParent = await realDirectory(dirname(candidate))
  if (!realParent) refused(`${role} path parent unavailable`)
  const target = join(realParent, basename(candidate))
  if (inside(bundle, target)) refused(`${role} must be outside the measured bundle`)
  let resolved = target
  try { resolved = await realpath(candidate) }
  catch (error) {
    const code = error instanceof Error && "code" in error ? (error as NodeJS.ErrnoException).code : undefined
    if (code !== "ENOENT") refused(`${role} path unavailable`)
  }
  if (inside(bundle, resolved)) refused(`${role} must be outside the measured bundle`)
  return target
}

export async function writeSignatureFile(bundleDir: string, signaturePath: string, signature: ReleaseSignature) {
  const target = await assertOutsideBundle(bundleDir, signaturePath, "signature")
  let file: Awaited<ReturnType<typeof open>>
  try { file = await open(target, "wx", 0o600) }
  catch { refused("signature output unavailable") }
  try {
    await file.chmod(0o600)
    await file.writeFile(JSON.stringify(signature, null, 2) + "\n")
    await file.sync()
  } finally { await file.close() }
}
