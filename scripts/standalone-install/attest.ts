import { resolve } from "node:path"
import {
  assertOutsideBundle, readPrivateKeyFile, readSignatureFile, readTrustFile, signReleaseAttestation,
  writeSignatureFile,
} from "./attestation"
import { readManifestBytes, verifyBundle, verifyReleaseAttestation } from "./manifest"

async function stdinKey() {
  if (process.stdin.isTTY) throw new Error("Signing key required on stdin")
  let pem = ""
  for await (const chunk of process.stdin) {
    const text = typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("ascii")
    if (text.length + pem.length > 8192) throw new Error("Invalid signing key")
    pem += text
  }
  if (!pem) throw new Error("Invalid signing key")
  return pem
}

function parseSign(args: string[]) {
  const [, bundle, output, flag, keyFile] = args
  if (!bundle || !output || (args.length !== 3 && args.length !== 5) ||
    (args.length === 5 && (flag !== "--key-file" || !keyFile))) throw new Error("Invalid arguments")
  return { bundle: resolve(bundle), output: resolve(output), keyFile: keyFile ? resolve(keyFile) : undefined }
}

async function sign(args: string[]) {
  const parsed = parseSign(args)
  const manifest = await verifyBundle(parsed.bundle)
  const manifestBytes = await readManifestBytes(parsed.bundle, manifest)
  if (parsed.keyFile) await assertOutsideBundle(parsed.bundle, parsed.keyFile, "key")
  const privateKeyPem = parsed.keyFile ? await readPrivateKeyFile(parsed.keyFile) : await stdinKey()
  const signature = await signReleaseAttestation({ manifestBytes, privateKeyPem })
  await writeSignatureFile(parsed.bundle, parsed.output, signature)
  return {
    ok: true, schemaVersion: 1, algorithm: signature.algorithm, keyId: signature.keyId,
    issuedAt: signature.issuedAt, subjectDigest: signature.subjectDigest,
  }
}

async function verify(args: string[]) {
  const [, bundleArg, signatureArg, trustArg] = args
  if (args.length !== 4 || !bundleArg || !signatureArg || !trustArg) throw new Error("Invalid arguments")
  const bundleDir = resolve(bundleArg)
  const signaturePath = resolve(signatureArg)
  const trustPath = resolve(trustArg)
  const manifest = await verifyBundle(bundleDir)
  await assertOutsideBundle(bundleDir, signaturePath, "signature")
  await assertOutsideBundle(bundleDir, trustPath, "trust")
  const signature = await readSignatureFile(signaturePath)
  const trust = await readTrustFile(trustPath)
  return verifyReleaseAttestation({ bundleDir, manifest, signature, trust })
}

async function main(args: string[]) {
  if (process.getuid?.() === 0) throw new Error("Unprivileged user required")
  process.umask(0o077)
  if (args[0] === "sign") return sign(args)
  if (args[0] === "verify") return verify(args)
  throw new Error("Invalid operation")
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(await main(process.argv.slice(2))))
  } catch {
    console.error(JSON.stringify({ ok: false, error: "Release attestation failed. Check bundle, sidecar, independent trust anchor and key." }))
    process.exitCode = 1
  }
}
