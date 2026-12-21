import { afterEach, expect, test } from "bun:test"
import { createHash, verify as cryptoVerify } from "node:crypto"
import { chmod, link, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { exportPKCS8, exportSPKI, generateKeyPair } from "jose"
import { openStandaloneConversationStorage } from "../scripts/standalone-conversation-storage"
import { offlineCapabilities } from "../scripts/standalone-install/diagnostics"
import {
  captureSelection, captureState, expectInstalled, expectRefusal, expectSelected, fixtureVersion as version,
  hash, releaseCli, seedState, stageInstaller,
} from "./fixtures/standalone-install-state"
import {
  assertOutsideBundle, spkiKeyId, signReleaseAttestation, validateReleaseSignature, validateReleaseTrust,
  verifyReleaseSignature,
} from "../scripts/standalone-install/attestation"
import { generateManifest, readManifestBytes, verifyBundle, verifyReleaseAttestation } from "../scripts/standalone-install/manifest"
import { activateRelease } from "../scripts/standalone-install/release"
import {
  generateProvenance, generateReleaseNotes, generateSBOM, lockfilePins, releasePayloadDigest,
  serializeReleaseDocument, standalonePackages, validateReleaseDocuments, type ReleaseComponents,
} from "../scripts/standalone-install/release-documents"

const arch: "arm64" | "x64" = process.arch === "arm64" ? "arm64" : "x64"
const target = { os: "linux" as const, arch }
const data = { min: 1, max: 1 }
const defaultCapabilities = { enabled: ["health"], disabled: ["browser", "email"] }
const directories: string[] = []

function iso(time: number) {
  return new Date(time).toISOString()
}

function sandbox() {
  return mkdtemp(join(tmpdir(), "release-attest-")).then(dir => {
    directories.push(dir)
    return dir
  })
}

afterEach(async () => {
  while (directories.length) {
    const dir = directories.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

const issuer = await generateKeyPair("ES256", { extractable: true })
const rotation = await generateKeyPair("ES256", { extractable: true })
const privateKeyPem = await exportPKCS8(issuer.privateKey)
const publicKeyPem = await exportSPKI(issuer.publicKey)
const rotationPublicKeyPem = await exportSPKI(rotation.publicKey)
const issuerKeyId = spkiKeyId(publicKeyPem)
const rotationKeyId = spkiKeyId(rotationPublicKeyPem)
const keyBodyMarker = privateKeyPem.slice(40, 100)

function trustFor(keyId = issuerKeyId, publicKey = publicKeyPem, now = Date.now()) {
  return {
    schemaVersion: 1 as const,
    keys: [{
      keyId, algorithm: "ES256" as const, publicKey, status: "active" as const,
      notBefore: iso(now - 3_600_000), notAfter: iso(now + 3_600_000),
    }],
  }
}

async function makeBundle(options: {
  version?: string; binaryBytes?: Uint8Array; humanNotes?: string; signer?: "issuer" | "rotation"
  capabilities?: typeof offlineCapabilities
} = {}) {
  const dir = await sandbox()
  const releaseVersion = options.version ?? version
  const capabilities = options.capabilities ?? defaultCapabilities
  await mkdir(join(dir, "bin"))
  const binary = options.binaryBytes ?? new TextEncoder().encode("fixture executable")
  const binaryHash = hash(binary)
  await writeFile(join(dir, "bin/aboiteau"), binary, { mode: 0o700 })
  const components: ReleaseComponents = {
    bun: { version: "1.4.5", sha256: hash("bun-executable"), license: "MIT", thirdPartyNotices: "review pending" },
    host: "glibc",
    sqlite: { version: "3.50.4", license: "public domain" },
    packages: standalonePackages.map(item => item.name + "@" + item.version + " " + item.license).sort(),
    packageHashes: Object.fromEntries(standalonePackages.map(item =>
      [item.name + "@" + item.version, hash("package:" + item.name + "@" + item.version)])),
  }
  const componentsText = JSON.stringify(components)
  const sbom = generateSBOM({
    version: releaseVersion, target, executableSha256: binaryHash, components,
    timestamp: "2026-12-18T00:00:00.000Z",
  })
  const sbomText = serializeReleaseDocument(sbom)
  const notes = generateReleaseNotes({
    version: releaseVersion, target, data, capabilities,
    humanNotes: options.humanNotes ?? "Synthetic fixture release notes with no credentials.",
    securityFixes: ["None recorded in this fixture release."],
  })
  const entries = [
    { path: "bin/aboiteau", version: releaseVersion, license: "MIT", bytes: binary.byteLength, sha256: binaryHash },
    { path: "components.json", version: releaseVersion, license: "MIT", bytes: Buffer.byteLength(componentsText), sha256: hash(componentsText) },
    { path: "sbom.cdx.json", version: releaseVersion, license: "MIT", bytes: Buffer.byteLength(sbomText), sha256: hash(sbomText) },
    { path: "RELEASE-NOTES.md", version: releaseVersion, license: "MIT", bytes: Buffer.byteLength(notes), sha256: hash(notes) },
  ]
  const lockfiles = [...lockfilePins()].map(([path, sha256]) => ({ path, sha256 }))
  const provenance = generateProvenance({
    version: releaseVersion, target, source: { revision: "a".repeat(40), cleanTree: true }, components,
    glibcVersion: "2.39", commands: ["bun build --compile <fixture>"], lockfiles,
    payloadDigest: releasePayloadDigest(entries),
    reproducibility: { status: "not_run", note: "Fixture single build; no second-build comparison" },
  })
  const provenanceText = serializeReleaseDocument(provenance)
  await writeFile(join(dir, "components.json"), componentsText)
  await writeFile(join(dir, "sbom.cdx.json"), sbomText)
  await writeFile(join(dir, "RELEASE-NOTES.md"), notes)
  await writeFile(join(dir, "provenance.json"), provenanceText)
  const manifest = await generateManifest(dir, {
    version: releaseVersion, target, data, capabilities, dependencies: [],
    files: [...entries, { path: "provenance.json", version: releaseVersion, license: "MIT" }].map(entry => ({
      path: entry.path, version: entry.version, license: entry.license,
    })),
  })
  const manifestText = JSON.stringify(manifest)
  await writeFile(join(dir, "manifest.json"), manifestText)
  const rotated = options.signer === "rotation"
  const signature = await signReleaseAttestation({
    manifestBytes: Buffer.from(manifestText),
    privateKeyPem: rotated ? await exportPKCS8(rotation.privateKey) : privateKeyPem,
  })
  const trust = rotated ? trustFor(rotationKeyId, rotationPublicKeyPem) : trustFor()
  return {
    dir, manifest, manifestText, components, provenance, sbom, notes, signature,
    trust, componentsText, sbomText, provenanceText,
  }
}

async function attestationCli(args: string[], stdin = "", env: Record<string, string> = {}) {
  const child = Bun.spawn([process.execPath, "--no-env-file", "scripts/standalone-install/attest.ts", ...args], {
    cwd: join(import.meta.dir, ".."), stdin: new Blob([stdin]), stdout: "pipe", stderr: "pipe", env,
  })
  const [exit, out, err] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ])
  return { exit, out, err }
}

test("builds strict provenance, CycloneDX 1.5 SBOM, notes and verifies manifest parity", async () => {
  const bundle = await makeBundle()
  expect(await verifyBundle(bundle.dir)).toEqual(bundle.manifest)
  expect(await readManifestBytes(bundle.dir, bundle.manifest)).toEqual(new Uint8Array(Buffer.from(bundle.manifestText)))
  const validation = validateReleaseDocuments({
    manifest: bundle.manifest, provenance: bundle.provenance, sbom: bundle.sbom,
    notes: bundle.notes, components: bundle.components,
  })
  expect(validation).toMatchObject({ ok: true, errors: [] })
  expect(bundle.provenance.release.version).toBe(version)
  expect(bundle.provenance.target).toEqual(target)
  expect(bundle.provenance.source).toEqual({ revision: "a".repeat(40), cleanTree: true })
  expect(bundle.provenance.integrity.payload.digest).toBe(releasePayloadDigest(bundle.manifest.files))
  expect(bundle.provenance.lockfiles).toHaveLength(lockfilePins().size)
  expect(bundle.provenance.reproducibility).toMatchObject({ status: "not_run" })
  expect(bundle.sbom).toMatchObject({ bomFormat: "CycloneDX", specVersion: "1.5", version: 1 })
  expect(bundle.sbom.metadata.properties.map(item => item.name)).toEqual(expect.arrayContaining(["aboiteau:scope", "aboiteau:limits", "aboiteau:target"]))
  expect(bundle.sbom.components).toHaveLength(3 + standalonePackages.length)
  expect(bundle.notes).toContain("- Data compatibility: 1 to 1")
  expect(bundle.notes).toContain("- Capabilities enabled: health")
  expect(bundle.notes).toContain("## Security fixes")
  const report = await verifyReleaseAttestation({
    bundleDir: bundle.dir, manifest: bundle.manifest, signature: bundle.signature, trust: bundle.trust,
  })
  expect(report).toMatchObject({
    ok: true, schemaVersion: 1, version, target, keyId: issuerKeyId, algorithm: "ES256",
    subjectDigest: hash(bundle.manifestText), payloadDigest: bundle.provenance.integrity.payload.digest,
  })
  expect(JSON.stringify(report)).not.toContain(bundle.dir)
  expect(JSON.stringify(report)).not.toContain("PRIVATE KEY")
})

test("an independent verifier confirms the ES256 header, subject digest and key id", async () => {
  const bundle = await makeBundle()
  const raw = Buffer.from(bundle.manifestText)
  const header = JSON.stringify({
    alg: "ES256", typ: "aboiteau-release-attestation-v1", kid: bundle.signature.keyId,
    iat: bundle.signature.issuedAt, sub: bundle.signature.subjectDigest,
  })
  const headerEncoded = Buffer.from(header).toString("base64url")
  const payloadEncoded = raw.toString("base64url")
  const verified = cryptoVerify("sha256", Buffer.from(headerEncoded + "." + payloadEncoded), {
    key: publicKeyPem, dsaEncoding: "ieee-p1363",
  }, Buffer.from(bundle.signature.signature, "base64url"))
  expect(verified).toBe(true)
  expect(bundle.signature.subjectDigest).toBe(hash(raw))
  expect(bundle.signature.keyId).toBe(createHash("sha256").update(
    (await import("node:crypto")).createPublicKey(publicKeyPem).export({ type: "spki", format: "der" }),
  ).digest("hex"))
  expect(await verifyReleaseSignature({
    manifestBytes: raw, signature: bundle.signature, trust: bundle.trust,
  })).toMatchObject({ keyId: issuerKeyId, subjectDigest: hash(raw) })
  for (const field of ["issuedAt", "subjectDigest", "keyId"]) {
    const changed = { ...bundle.signature, [field]: field === "issuedAt" ? "2026-12-17T00:00:00.000Z" : "b".repeat(64) }
    await expect(verifyReleaseSignature({ manifestBytes: raw, signature: changed, trust: bundle.trust })).rejects.toThrow()
  }
})

test("refuses tampered manifest, provenance, SBOM, notes, unsigned or mismatched requests", async () => {
  const bundle = await makeBundle()
  const original = {
    manifest: bundle.manifestText, provenance: bundle.provenanceText, sbom: bundle.sbomText, notes: bundle.notes,
  }
  const verify = (signature: unknown = bundle.signature, manifest = bundle.manifest, trust: unknown = bundle.trust) =>
    verifyReleaseAttestation({ bundleDir: bundle.dir, manifest, signature, trust })
  for (const file of ["provenance.json", "sbom.cdx.json", "RELEASE-NOTES.md"]) {
    const path = join(bundle.dir, file)
    const text = await readFile(path, "utf8")
    await writeFile(path, text + " ")
    await expect(verify()).rejects.toThrow()
    await writeFile(path, text)
  }
  await writeFile(join(bundle.dir, "manifest.json"), " " + bundle.manifestText)
  await expect(verify()).rejects.toThrow("digest")
  await writeFile(join(bundle.dir, "manifest.json"), bundle.manifestText)
  expect(await verify()).toMatchObject({ ok: true })
  await expect(verifyReleaseAttestation({
    bundleDir: bundle.dir, manifest: bundle.manifest, signature: undefined, trust: bundle.trust,
  })).rejects.toThrow()
  const invalidSignatures: Array<[string, unknown]> = [
    ["null", null], ["empty", {}],
    ["unknown field", { ...bundle.signature, extra: true }],
    ["schema version", { ...bundle.signature, schemaVersion: 2 }],
    ["rs256", { ...bundle.signature, algorithm: "RS256" }],
    ["none", { ...bundle.signature, algorithm: "none" }],
    ["subject digest", { ...bundle.signature, subjectDigest: "b".repeat(64) }],
    ["signature bytes", {
      ...bundle.signature,
      signature: bundle.signature.signature.slice(0, 10) +
        (bundle.signature.signature[10] === "A" ? "B" : "A") +
        bundle.signature.signature.slice(11),
    }],
  ]
  for (const [name, signature] of invalidSignatures) {
    await expect(verify(signature), name).rejects.toThrow()
  }
  await expect(verify(bundle.signature, { ...bundle.manifest, version: "0.1.1" })).rejects.toThrow("mismatch")
  await expect(verifyReleaseAttestation({
    bundleDir: bundle.dir, manifest: bundle.manifest, signature: bundle.signature, trust: undefined,
  })).rejects.toThrow()
  await expect(verify(bundle.signature, bundle.manifest, { schemaVersion: 1, keys: [] })).rejects.toThrow()
  expect(await readFile(join(bundle.dir, "provenance.json"), "utf8")).toBe(original.provenance)
  expect(await readFile(join(bundle.dir, "sbom.cdx.json"), "utf8")).toBe(original.sbom)
  expect(await readFile(join(bundle.dir, "RELEASE-NOTES.md"), "utf8")).toBe(original.notes)
})

test("trust anchor refuses wrong, duplicate, unknown, revoked, expired and not-yet-valid keys", async () => {
  const bundle = await makeBundle()
  const now = Date.now()
  const verify = (trust: unknown, signature: unknown = bundle.signature) =>
    verifyReleaseSignature({
      manifestBytes: Buffer.from(bundle.manifestText), signature, trust, now,
    })
  const key = trustFor().keys[0]
  if (!key) throw new Error("missing trust fixture")
  await expect(verify(trustFor(rotationKeyId, rotationPublicKeyPem, now))).rejects.toThrow("unknown")
  await expect(verify(trustFor(issuerKeyId, rotationPublicKeyPem, now))).rejects.toThrow("mismatch")
  expect(() => validateReleaseTrust({ ...trustFor(), extra: true })).toThrow()
  expect(() => validateReleaseTrust({ schemaVersion: 2, keys: [key] })).toThrow("schema version")
  expect(() => validateReleaseTrust({ schemaVersion: 1, keys: [key, key] })).toThrow("duplicate")
  expect(() => validateReleaseTrust(trustFor(issuerKeyId, publicKeyPem, now) && {
    schemaVersion: 1, keys: [key, { ...key, keyId: rotationKeyId }],
  })).toThrow("mismatch")
  await expect(verify({ schemaVersion: 1, keys: [{ ...key, status: "revoked" }] })).rejects.toThrow("revoked")
  await expect(verify({
    schemaVersion: 1, keys: [{ ...key, notBefore: iso(now + 60_000), notAfter: iso(now + 120_000) }],
  })).rejects.toThrow("not yet valid")
  await expect(verify({
    schemaVersion: 1, keys: [{ ...key, notBefore: iso(now - 120_000), notAfter: iso(now - 60_000) }],
  })).rejects.toThrow("expired")
  const rotatedPrivateKey = await exportPKCS8(rotation.privateKey)
  const rotatedSignature = await signReleaseAttestation({
    manifestBytes: Buffer.from(bundle.manifestText), privateKeyPem: rotatedPrivateKey,
  })
  const rotationTrust = {
    schemaVersion: 1 as const,
    keys: [
      { ...key, status: "revoked" as const },
      {
        keyId: rotationKeyId, algorithm: "ES256" as const, publicKey: rotationPublicKeyPem,
        status: "active" as const, notBefore: iso(now - 60_000), notAfter: iso(now + 3_600_000),
      },
    ],
  }
  expect(await verifyReleaseSignature({
    manifestBytes: Buffer.from(bundle.manifestText), signature: rotatedSignature, trust: rotationTrust, now,
  })).toMatchObject({ keyId: rotationKeyId })
  await expect(verify(rotationTrust, bundle.signature)).rejects.toThrow("revoked")
  const overlapTrust = {
    schemaVersion: 1 as const,
    keys: [
      key,
      {
        keyId: rotationKeyId, algorithm: "ES256" as const, publicKey: rotationPublicKeyPem,
        status: "active" as const, notBefore: iso(now - 60_000), notAfter: iso(now + 3_600_000),
      },
    ],
  }
  expect(await verifyReleaseSignature({
    manifestBytes: Buffer.from(bundle.manifestText), signature: rotatedSignature, trust: overlapTrust, now,
  })).toMatchObject({ keyId: rotationKeyId })
  expect(await verifyReleaseSignature({
    manifestBytes: Buffer.from(bundle.manifestText), signature: bundle.signature, trust: overlapTrust, now,
  })).toMatchObject({ keyId: issuerKeyId })
  expect(() => validateReleaseSignature({ ...bundle.signature, extra: true })).toThrow("unknown")
  expect(() => validateReleaseSignature({ ...bundle.signature, schemaVersion: 2 })).toThrow("schema version")
  expect(() => validateReleaseSignature({ ...bundle.signature, algorithm: "ES384" })).toThrow("algorithm")
})

test("provenance, SBOM, components and release notes reject strict schema and consistency drift", async () => {
  const bundle = await makeBundle()
  const base = {
    manifest: bundle.manifest, provenance: bundle.provenance, sbom: bundle.sbom,
    notes: bundle.notes, components: bundle.components,
  }
  const validate = (change: Record<string, unknown>) => validateReleaseDocuments({ ...base, ...change })
  const clean = validate({})
  expect(clean.ok).toBe(true)
  const provenance = (change: Record<string, unknown>) => validate({ provenance: { ...bundle.provenance, ...change } })
  for (const change of [
    { extra: true }, { schemaVersion: 2 }, { release: { version: "9.9.9" } },
    { source: { revision: "a".repeat(40), cleanTree: false } },
    { builder: { ...bundle.provenance.builder, bun: { version: "1.4.5", executableSha256: "0".repeat(64) } } },
    { integrity: { manifestFile: "manifest.json", payload: { algorithm: "sha256", digest: "0".repeat(64) } } },
    { lockfiles: [{ path: "bun.lock", sha256: "0".repeat(64) }] },
    { lockfiles: bundle.provenance.lockfiles.slice(0, -1) },
    { lockfiles: [...bundle.provenance.lockfiles, bundle.provenance.lockfiles[0]] },
    { lockfiles: [...bundle.provenance.lockfiles.slice(0, -1), bundle.provenance.lockfiles[0]] },
    { lockfiles: [...bundle.provenance.lockfiles].reverse() },
    { lockfiles: bundle.provenance.lockfiles.map((lockfile, index) =>
      index === 0 ? { ...lockfile, sha256: "0".repeat(64) } : lockfile) },
    { reproducibility: { status: "verified", referenceExecutableSha256: "0".repeat(64), note: "wrong digest" } },
    { reproducibility: { status: "verified", note: "missing digest" } },
    { reproducibility: { status: "not_run", referenceExecutableSha256: "0".repeat(64), note: "claims digest" } },
  ]) {
    expect(provenance(change).ok).toBe(false)
  }
  expect(provenance({
    reproducibility: {
      status: "verified", referenceExecutableSha256: hash("fixture executable"), note: "matching digest",
    },
  }).ok).toBe(true)
  const sbom = (change: Record<string, unknown>) => validate({ sbom: { ...bundle.sbom, ...change } })
  for (const change of [
    { extra: true }, { specVersion: "1.4" }, { bomFormat: "SPDX" },
    { metadata: { ...bundle.sbom.metadata, extra: true } },
    { metadata: { ...bundle.sbom.metadata, properties: bundle.sbom.metadata.properties.filter(item => item.name !== "aboiteau:limits") } },
    { metadata: { ...bundle.sbom.metadata, properties: [...bundle.sbom.metadata.properties, ...bundle.sbom.metadata.properties.slice(0, 1)] } },
    { metadata: { ...bundle.sbom.metadata, properties: [...bundle.sbom.metadata.properties, { name: "aboiteau:extra", value: "extra" }] } },
    { metadata: { ...bundle.sbom.metadata, properties: bundle.sbom.metadata.properties.map(item =>
      item.name === "aboiteau:scope" ? { ...item, value: "altered scope" } : item) } },
    { metadata: { ...bundle.sbom.metadata, properties: bundle.sbom.metadata.properties.map(item =>
      item.name === "aboiteau:limits" ? { ...item, value: "altered limits" } : item) } },
    { metadata: { ...bundle.sbom.metadata, component: { ...bundle.sbom.metadata.component,
      properties: [{ name: "aboiteau:role", value: "altered-role" }] } } },
    { metadata: { ...bundle.sbom.metadata, component: { ...bundle.sbom.metadata.component,
      hashes: [{ alg: "SHA-256", content: hash("release") }] } } },
    { components: bundle.sbom.components.slice(0, -1) },
    { components: bundle.sbom.components.map((component, index) => index === bundle.sbom.components.length - 1
      ? { ...component, version: "9.9.9" } : component) },
    { components: bundle.sbom.components.map((component, index) => index === bundle.sbom.components.length - 1
      ? { ...component, licenses: [{ license: { id: "ISC" } }] } : component) },
    { components: bundle.sbom.components.map((component, index) => index === bundle.sbom.components.length - 1
      ? { ...component, licenses: [...component.licenses, ...component.licenses] } : component) },
    { components: bundle.sbom.components.map((component, index) => index === 0
      ? { ...component, properties: [...(component.properties ?? []), { name: "aboiteau:path", value: "dup" }] }
      : component) },
    { components: bundle.sbom.components.map((component, index) => index === 0
      ? { ...component, properties: [...(component.properties ?? []), { name: "aboiteau:extra", value: "extra" }] }
      : component) },
    { components: bundle.sbom.components.map(component => component["bom-ref"] === "bin/aboiteau"
      ? { ...component, properties: [{ name: "aboiteau:path", value: "bin/other" }] } : component) },
    { components: bundle.sbom.components.map(component => component["bom-ref"] === "builder/bun"
      ? { ...component, properties: component.properties?.map(item => item.name === "aboiteau:thirdPartyNotices"
        ? { ...item, value: "reviewed" } : item) } : component) },
    { components: bundle.sbom.components.map(component => component["bom-ref"] === "library/sqlite"
      ? { ...component, hashes: [{ alg: "SHA-256", content: hash("sqlite") }] } : component) },
    { components: bundle.sbom.components.map(component => component["bom-ref"] === "library/sqlite"
      ? { ...component, properties: component.properties?.map(item => item.name === "aboiteau:hash"
        ? { ...item, value: "recorded" } : item) } : component) },
    { components: bundle.sbom.components.map(component => component["bom-ref"] === "pkg/jose@6.2.17"
      ? { ...component, properties: [
        { name: "aboiteau:hashScope", value: "binary" },
        { name: "aboiteau:releaseInput", value: "standalone-package-pin" },
      ] } : component) },
  ]) {
    expect(sbom(change).ok).toBe(false)
  }
  expect(validate({ components: { ...bundle.components, packages: bundle.components.packages.slice(1) } }).ok).toBe(false)
  expect(validate({ components: { ...bundle.components, packageHashes: {} } }).ok).toBe(false)
  for (const change of [
    { notes: bundle.notes.replace("# Aboiteau standalone release 0.1.0", "# Aboiteau standalone release 0.1.1") },
    { notes: bundle.notes.replace("- Data compatibility: 1 to 1", "- Data compatibility: 1 to 2") },
    { notes: bundle.notes.replace("- Capabilities enabled: health", "- Capabilities enabled: browser") },
    { notes: bundle.notes.replace("## Security fixes", "## Security") },
    { notes: bundle.notes.replace("None recorded", "Authorization: Bearer synthetic01234567") },
    { notes: "missing sections" },
  ]) {
    expect(validate(change).ok).toBe(false)
  }
  const driftDir = bundle.dir
  const drifted = bundle.provenanceText.replace('"schemaVersion": 1', '"schemaVersion": 1, "extra": true')
  await writeFile(join(driftDir, "provenance.json"), drifted)
  const stale = JSON.parse(await readFile(join(driftDir, "manifest.json"), "utf8")) as typeof bundle.manifest
  const file = stale.files.find(entry => entry.path === "provenance.json")
  if (!file) throw new Error("missing provenance manifest entry")
  file.bytes = Buffer.byteLength(drifted)
  file.sha256 = hash(drifted)
  await writeFile(join(driftDir, "manifest.json"), JSON.stringify(stale))
  await expect(verifyBundle(driftDir)).rejects.toThrow("release documents")
})

test("signing CLI keeps key material out of outputs and refuses unsafe keys and sidecars", async () => {
  const bundle = await makeBundle()
  const side = await sandbox()
  const keyPath = join(side, "signing.pem")
  const signaturePath = join(side, "manifest.sig.json")
  const trustPath = join(side, "trust.json")
  await writeFile(keyPath, privateKeyPem, { mode: 0o600 })
  await chmod(keyPath, 0o600)
  await writeFile(trustPath, JSON.stringify(bundle.trust))
  const signed = await attestationCli(["sign", bundle.dir, signaturePath, "--key-file", keyPath])
  expect(signed).toMatchObject({ exit: 0, err: "" })
  expect(JSON.parse(signed.out)).toMatchObject({ ok: true, algorithm: "ES256", keyId: issuerKeyId })
  const signatureText = await readFile(signaturePath, "utf8")
  expect(JSON.parse(signatureText)).toMatchObject({ schemaVersion: 1, algorithm: "ES256", keyId: issuerKeyId })
  expect((await lstat(signaturePath)).mode & 0o7777).toBe(0o600)
  const verified = await attestationCli(["verify", bundle.dir, signaturePath, trustPath])
  expect(verified).toMatchObject({ exit: 0, err: "" })
  expect(JSON.parse(verified.out)).toMatchObject({ ok: true, keyId: issuerKeyId, version })
  const stdinSignature = join(side, "stdin.sig.json")
  const stdinSigned = await attestationCli(["sign", bundle.dir, stdinSignature], privateKeyPem)
  expect(stdinSigned).toMatchObject({ exit: 0, err: "" })
  expect(JSON.parse(await readFile(stdinSignature, "utf8"))).toMatchObject({ keyId: issuerKeyId })
  const releaseCli = Bun.spawn([
    process.execPath, "--no-env-file", "scripts/standalone-install/cli.ts",
    "verify", bundle.dir, signaturePath, trustPath,
  ], { cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe", env: {} })
  const [releaseExit, releaseOut, releaseErr] = await Promise.all([
    releaseCli.exited, new Response(releaseCli.stdout).text(), new Response(releaseCli.stderr).text(),
  ])
  expect(releaseExit).toBe(0)
  expect(releaseErr).toBe("")
  expect(JSON.parse(releaseOut)).toMatchObject({ ok: true, keyId: issuerKeyId, version })
  for (const text of [signed.out, signed.err, signatureText, verified.out, verified.err, stdinSigned.out, stdinSigned.err, releaseOut]) {
    expect(text).not.toContain("PRIVATE KEY")
    expect(text).not.toContain(keyBodyMarker)
  }
  for (const file of ["manifest.json", "provenance.json", "sbom.cdx.json", "RELEASE-NOTES.md", "components.json"]) {
    const text = await readFile(join(bundle.dir, file), "utf8")
    expect(text).not.toContain("PRIVATE KEY")
    expect(text).not.toContain(keyBodyMarker)
  }
  const looseKey = join(side, "loose.pem")
  await writeFile(looseKey, privateKeyPem, { mode: 0o600 })
  await chmod(looseKey, 0o644)
  const refusedLoose = await attestationCli(["sign", bundle.dir, join(side, "loose.sig.json"), "--key-file", looseKey])
  expect(refusedLoose.exit).toBe(1)
  expect(refusedLoose.err).not.toContain(keyBodyMarker)
  const linkKey = join(side, "link.pem")
  await symlink(keyPath, linkKey)
  const refusedLink = await attestationCli(["sign", bundle.dir, join(side, "link.sig.json"), "--key-file", linkKey])
  expect(refusedLink.exit).toBe(1)
  const badStdin = "-----BEGIN PRIVATE KEY-----" + String.fromCharCode(10) + "CANARY_SECRET_KEY_MATERIAL" + String.fromCharCode(10) + "-----END PRIVATE KEY-----"
  const refusedStdin = await attestationCli(["sign", bundle.dir, join(side, "bad.sig.json")], badStdin)
  expect(refusedStdin.exit).toBe(1)
  expect(refusedStdin.err).not.toContain("CANARY_SECRET_KEY_MATERIAL")
  const envKey = await attestationCli(["sign", bundle.dir, join(side, "env.sig.json")], "", { RELEASE_SIGNING_KEY: privateKeyPem })
  expect(envKey.exit).toBe(1)
  const inside = await attestationCli(["sign", bundle.dir, join(bundle.dir, "manifest.sig.json"), "--key-file", keyPath])
  expect(inside.exit).toBe(1)
  await expect(lstat(join(bundle.dir, "manifest.sig.json"))).rejects.toThrow()
  const argvKey = await attestationCli(["sign", bundle.dir, join(side, "argv.sig.json"), privateKeyPem])
  expect(argvKey.exit).toBe(1)
  expect(argvKey.err).not.toContain(keyBodyMarker)
  await expect(lstat(join(side, "argv.sig.json"))).rejects.toThrow()
  const badStdinVerify = await attestationCli(["verify", bundle.dir, signaturePath, trustPath], "CANARY_SECRET_KEY_MATERIAL")
  expect(badStdinVerify.exit).toBe(0)
  await chmod(signaturePath, 0o666)
  const looseSidecar = await attestationCli(["verify", bundle.dir, signaturePath, trustPath])
  expect(looseSidecar.exit).toBe(1)
  const tampered = await makeBundle()
  await writeFile(join(tampered.dir, "RELEASE-NOTES.md"), tampered.notes + "tampered")
  const refusedTampered = await attestationCli([
    "sign", tampered.dir, join(side, "tampered.sig.json"), "--key-file", keyPath,
  ])
  expect(refusedTampered.exit).toBe(1)
  await expect(lstat(join(side, "tampered.sig.json"))).rejects.toThrow()
})

test("signature and sidecar containment resolves symlinked parents, aliases and hardlinks", async () => {
  const bundle = await makeBundle()
  const side = await sandbox()
  const keyPath = join(side, "signing.pem")
  await writeFile(keyPath, privateKeyPem, { mode: 0o600 })
  await chmod(keyPath, 0o600)
  const linkedParent = join(side, "bundle-parent-link")
  await symlink(bundle.dir, linkedParent)
  const viaLinkedParent = await attestationCli([
    "sign", bundle.dir, join(linkedParent, "manifest.sig.json"), "--key-file", keyPath,
  ])
  expect(viaLinkedParent.exit).toBe(1)
  await expect(lstat(join(bundle.dir, "manifest.sig.json"))).rejects.toThrow()
  const realBundle = await realpath(bundle.dir)
  const viaAlias = await attestationCli([
    "sign", bundle.dir, join(realBundle, "manifest.sig.json"), "--key-file", keyPath,
  ])
  expect(viaAlias.exit).toBe(1)
  const missingParent = await attestationCli([
    "sign", bundle.dir, join(side, "missing-parent", "manifest.sig.json"), "--key-file", keyPath,
  ])
  expect(missingParent.exit).toBe(1)
  const hardKey = join(side, "hard-signing.pem")
  await link(keyPath, hardKey)
  const hardKeySign = await attestationCli([
    "sign", bundle.dir, join(side, "hard-key.sig.json"), "--key-file", hardKey,
  ])
  expect(hardKeySign.exit).toBe(1)
  await expect(lstat(join(side, "hard-key.sig.json"))).rejects.toThrow()
  const signaturePath = join(side, "manifest.sig.json")
  const trustPath = join(side, "trust.json")
  await writeFile(signaturePath, JSON.stringify(bundle.signature))
  await writeFile(trustPath, JSON.stringify(bundle.trust))
  const hardSignature = join(side, "hard-manifest.sig.json")
  await link(signaturePath, hardSignature)
  expect((await attestationCli(["verify", bundle.dir, hardSignature, trustPath])).exit).toBe(1)
  const hardTrust = join(side, "hard-trust.json")
  await link(trustPath, hardTrust)
  expect((await attestationCli(["verify", bundle.dir, signaturePath, hardTrust])).exit).toBe(1)
  await expect(assertOutsideBundle(bundle.dir, join(linkedParent, "manifest.json"), "signature"))
    .rejects.toThrow("outside the measured bundle")
  await expect(assertOutsideBundle(bundle.dir, join(realBundle, "manifest.json"), "trust"))
    .rejects.toThrow("outside the measured bundle")
  await expect(assertOutsideBundle(bundle.dir, join(side, "new.sig.json"), "signature"))
    .resolves.toBe(join(await realpath(side), "new.sig.json"))
})

test("five-argument CLI install verifies attestation and refuses before any state mutation", async () => {
  const bundle = await makeBundle({ binaryBytes: await readFile(process.execPath) })
  const side = await sandbox()
  const signaturePath = join(side, "manifest.sig.json")
  const trustPath = join(side, "release-trust.json")
  await writeFile(signaturePath, JSON.stringify(bundle.signature))
  await writeFile(trustPath, JSON.stringify(bundle.trust))
  const root = join(side, "root")
  const installed = await releaseCli(
    ["install", root, bundle.dir, signaturePath, trustPath], join(bundle.dir, "bin/aboiteau"),
  )
  expect(installed).toMatchObject({ exit: 0, err: "" })
  expect(JSON.parse(installed.out)).toMatchObject({ ok: true, changed: true, version })
  const database = join(root, "state", "workspace-tools.sqlite")
  const inode = (await lstat(database)).ino
  const current = await readlink(join(root, "current"))
  const tamperedSignature = join(side, "tampered.sig.json")
  await writeFile(tamperedSignature, JSON.stringify({ ...bundle.signature, subjectDigest: "b".repeat(64) }))
  const wrongTrust = join(side, "wrong-trust.json")
  await writeFile(wrongTrust, JSON.stringify(trustFor(rotationKeyId, rotationPublicKeyPem)))
  const expiredTrust = join(side, "expired-trust.json")
  await writeFile(expiredTrust, JSON.stringify(trustFor(issuerKeyId, publicKeyPem, Date.now() - 7_200_000)))
  const refusals: Array<[string, string]> = [
    [tamperedSignature, trustPath],
    [signaturePath, wrongTrust],
    [signaturePath, expiredTrust],
    [join(side, "missing.sig.json"), trustPath],
    [join(bundle.dir, "manifest.json"), trustPath],
  ]
  for (const [signature, trust] of refusals) {
    const refused = await releaseCli(["install", root, bundle.dir, signature, trust])
    expect(refused.exit).toBe(1)
    expect(refused.out).toBe("")
    expect(await readlink(join(root, "current"))).toBe(current)
    expect((await lstat(database)).ino).toBe(inode)
    await expect(lstat(join(root, ".release-lock"))).rejects.toThrow()
  }
  const freshRoot = join(side, "fresh-root")
  for (const [signature, trust] of refusals) {
    const refused = await releaseCli(["install", freshRoot, bundle.dir, signature, trust])
    expect(refused.exit).toBe(1)
    await expect(lstat(freshRoot)).rejects.toThrow()
  }
  await writeFile(join(bundle.dir, "manifest.json"), bundle.manifestText + "\n")
  const whitespaceRefusal = await releaseCli(["install", root, bundle.dir, signaturePath, trustPath])
  expect(whitespaceRefusal.exit).toBe(1)
  expect(whitespaceRefusal.err).toContain("Release attestation refused: subject digest mismatch")
  expect(await readlink(join(root, "current"))).toBe(current)
  expect((await lstat(database)).ino).toBe(inode)
  await expect(lstat(join(root, ".release-lock"))).rejects.toThrow()
}, 30000)

test("attested CLI refuses different signed contents under an installed version and accepts the original retry", async () => {
  const binaryBytes = await readFile(process.execPath)
  const original = await makeBundle({ binaryBytes, humanNotes: "Original fixture release." })
  const alternate = await makeBundle({ binaryBytes, humanNotes: "Alternate fixture release." })
  expect(original.manifest.version).toBe(version)
  expect(alternate.manifest.version).toBe(version)
  expect(alternate.signature.subjectDigest).not.toBe(original.signature.subjectDigest)
  expect(alternate.provenance.integrity.payload.digest).not.toBe(original.provenance.integrity.payload.digest)

  const side = await sandbox()
  const root = join(side, "root")
  const trust = join(side, "release-trust.json")
  await writeFile(trust, JSON.stringify(original.trust), { mode: 0o600 })
  const first = await stageInstaller(root, original, trust)
  const second = await stageInstaller(root, alternate, trust)
  await first.verify(issuerKeyId)
  await second.verify(issuerKeyId)

  // Give the rollback pointer a real target before installing the signed pair.
  const prior = await makeBundle({ version: "0.0.9" })
  await activateRelease(root, prior.dir)
  expectInstalled(await first.install(), version, true)
  const expectStateUnchanged = await seedState(root)
  const expectSelectionUnchanged = await captureSelection(root, original, prior)
  expectRefusal(await second.install(), "Release version already has different contents or staging changed")
  await expectSelectionUnchanged()
  await expectStateUnchanged()
  expectInstalled(await first.install(), version, false)
  await expectSelectionUnchanged()
  await expectStateUnchanged()
}, 30000)

async function stageUpgrade(binaryBytes: Uint8Array) {
  const original = await makeBundle({ binaryBytes, version: "0.1.0", signer: "issuer" })
  const upgrade = await makeBundle({ binaryBytes, version: "0.2.0", signer: "rotation" })
  const side = await sandbox()
  const root = join(side, "root")
  const trust = join(side, "release-trust.json")
  const first = await stageInstaller(root, original, trust)
  const second = await stageInstaller(root, upgrade, trust)
  return { root, trust, original, upgrade, first, second }
}

test("attested CLI upgrades during signer overlap and refuses a newer release from the revoked signer", async () => {
  const binaryBytes = await readFile(process.execPath)
  const { root, trust, original, upgrade, first, second } = await stageUpgrade(binaryBytes)
  const newer = await makeBundle({ binaryBytes, version: "0.3.0", signer: "issuer" })
  const third = await stageInstaller(root, newer, trust)

  await writeFile(trust, JSON.stringify(original.trust), { mode: 0o600 })
  await first.verify(issuerKeyId)
  expectInstalled(await first.install(), "0.1.0", true)
  const expectStateUnchanged = await seedState(root)
  const expectOriginal = await captureSelection(root, original)
  expectRefusal(await second.install(), "Release attestation refused: unknown trust key")
  await expect(lstat(join(root, "releases/0.2.0"))).rejects.toHaveProperty("code", "ENOENT")
  await expectOriginal()
  await expectStateUnchanged()

  const keys = [...original.trust.keys, ...upgrade.trust.keys]
  await writeFile(trust, JSON.stringify({ schemaVersion: 1, keys }))
  await second.verify(rotationKeyId)
  expectInstalled(await second.install(), "0.2.0", true)
  await expectStateUnchanged()
  const expectUpgrade = await captureSelection(root, upgrade, original)

  // The exact same newer bundle verifies until the original signer is revoked.
  expect(newer.manifest.version).toBe("0.3.0")
  await third.verify(issuerKeyId)
  const revoked = keys.map(key => key.keyId === issuerKeyId ? { ...key, status: "revoked" } : key)
  await writeFile(trust, JSON.stringify({ schemaVersion: 1, keys: revoked }))
  expectRefusal(await third.install(), "Release attestation refused: revoked trust key")
  await expect(lstat(join(root, "releases/0.3.0"))).rejects.toHaveProperty("code", "ENOENT")
  await expectUpgrade()
  await expectStateUnchanged()
  await second.verify(rotationKeyId)
  expectInstalled(await second.install(), "0.2.0", false)
  await expectUpgrade()
  await expectStateUnchanged()
}, 60000)

async function installTrustedUpgrade(binaryBytes: Uint8Array) {
  const { root, trust, original, upgrade, first, second } = await stageUpgrade(binaryBytes)
  const keys = [...original.trust.keys, ...upgrade.trust.keys]
  await writeFile(trust, JSON.stringify({ schemaVersion: 1, keys }), { mode: 0o600 })
  await first.verify(issuerKeyId)
  expectInstalled(await first.install(), "0.1.0", true)
  const expectStateUnchanged = await seedState(root)
  await second.verify(rotationKeyId)
  expectInstalled(await second.install(), "0.2.0", true)
  await expectSelected(root, "current", upgrade)
  await expectSelected(root, "previous", original)
  await expectStateUnchanged()
  return { root, trust, original, upgrade, expectStateUnchanged }
}

test("CLI rollback and reversal preserve shared state after two attested installs", async () => {
  const { root, original, upgrade, expectStateUnchanged } = await installTrustedUpgrade(await readFile(process.execPath))
  const executable = join(root, "current/bin/aboiteau")
  for (const [from, to] of [[upgrade, original], [original, upgrade]] as const) {
    const result = await releaseCli(["rollback", root], executable, from.manifest.version)
    expect(result).toMatchObject({ exit: 0, err: "" })
    expect(JSON.parse(result.out)).toEqual({ ok: true })
    await expectSelected(root, "current", to)
    await expectSelected(root, "previous", from)
    await expectStateUnchanged()
  }
  const reopened = await openStandaloneConversationStorage(join(root, "state"), "fixture")
  try { expect(await reopened.storage.get("cursor")).toBe(17) } finally { await reopened.close() }
}, 60000)

test("attested CLI refuses a newer release with an existing writer lock and preserves staged evidence", async () => {
  const binaryBytes = await readFile(process.execPath)
  const { root, trust, original, upgrade } = await installTrustedUpgrade(binaryBytes)
  const candidate = await makeBundle({ binaryBytes, version: "0.3.0", signer: "issuer" })
  const installer = await stageInstaller(root, candidate, trust)
  await installer.verify(issuerKeyId)
  const expectSelectionUnchanged = await captureSelection(root, upgrade, original)
  const state = join(root, "state")
  const database = join(state, "workspace-tools.sqlite")
  const before = await readFile(database)
  const lock = join(root, ".release-lock")
  const staged = join(lock, "staged")
  const file = join(staged, "manifest.json")
  const partial = Buffer.from('{"partial":"CANARY_STAGED_RELEASE')
  await mkdir(staged, { recursive: true, mode: 0o700 })
  await writeFile(file, partial, { mode: 0o600 })
  const inodes = () => Promise.all([lock, staged, file, database].map(async path => (await lstat(path)).ino))
  const identities = await inodes()

  expectRefusal(await installer.install(), "Release writer active or interrupted; inspect the release lock")
  expect(await inodes()).toEqual(identities)
  expect(await readdir(lock)).toEqual(["staged"])
  expect(await readdir(staged)).toEqual(["manifest.json"])
  expect(await readFile(file)).toEqual(partial)
  await expect(lstat(join(root, "releases/0.3.0"))).rejects.toHaveProperty("code", "ENOENT")
  await expectSelectionUnchanged()
  expect((await readFile(database)).equals(before)).toBe(true)
  expect(await readFile(join(state, "data-version"), "utf8")).toBe("1\n")
  await expect(lstat(join(state, "serve.lock"))).rejects.toHaveProperty("code", "ENOENT")
  const reopened = await openStandaloneConversationStorage(state, "fixture")
  try { expect(await reopened.storage.get("cursor")).toBe(17) } finally { await reopened.close() }
}, 60000)

async function installForCheck(mode: "signed" | "legacy") {
  const bundle = await makeBundle({ binaryBytes: await readFile(process.execPath), capabilities: offlineCapabilities })
  const root = join(await sandbox(), "root")
  if (mode === "signed") {
    const trust = join(dirname(root), "release-trust.json")
    await writeFile(trust, JSON.stringify(bundle.trust), { mode: 0o600 })
    const staged = await stageInstaller(root, bundle, trust)
    await staged.verify(issuerKeyId)
    expectInstalled(await staged.install(), version, true)
  } else expectInstalled(await releaseCli(["install", root, bundle.dir], join(bundle.dir, "bin/aboiteau")), version, true)
  async function report(command: "check" | "inspect", exit: 0 | 1) {
    const result = await releaseCli([command, root], join(root, "current/bin/aboiteau"))
    expect(result).toMatchObject({ exit, err: "" })
    return JSON.parse(result.out)
  }
  return { root, report }
}

for (const mode of ["signed", "legacy"] as const) {
  test(`check reports unchecked signatures on a healthy ${mode} install`, async () => {
    const { report } = await installForCheck(mode)
    const healthy = { ok: true, errors: [], database: "private", capabilities: offlineCapabilities, dependencies: [] }
    expect(await report("inspect", 0)).toEqual(healthy)
    expect(await report("check", 0)).toEqual({
      ...healthy, version, health: 200, syntheticLimit: 429, recovered: false,
      maintenance: expect.stringMatching(/^(due|catch-up)$/), signatureStatus: "not_checked",
    })
  }, 30000)

  test(`check reports unchecked signatures and redacts an invalid marker on a ${mode} install`, async () => {
    const { root, report } = await installForCheck(mode)
    const marker = "private-fixture-marker"
    await writeFile(join(root, "state/data-version"), marker)
    const expectUnchanged = await captureState(root, marker)
    const refused = { ok: false, errors: ["Check state ownership, directory mode 0700 and the private data-version marker."],
      capabilities: { enabled: [], disabled: [] }, dependencies: [] }
    expect(await report("inspect", 1)).toEqual(refused)
    await expectUnchanged()
    expect(await report("check", 1)).toEqual({ ...refused, signatureStatus: "not_checked" })
    await expectUnchanged()
  }, 30000)
}

test("signed documented bundles still activate through the release lifecycle", async () => {
  const bundle = await makeBundle()
  expect(await verifyReleaseAttestation({
    bundleDir: bundle.dir, manifest: bundle.manifest, signature: bundle.signature, trust: bundle.trust,
  })).toMatchObject({ ok: true, version })
  const root = join(await sandbox(), "install")
  const result = await activateRelease(root, bundle.dir)
  expect(result).toMatchObject({ current: version, changed: true, dataVersion: 1 })
  expect(await verifyBundle(join(root, "releases", version))).toEqual(bundle.manifest)
  expect(await readFile(join(root, "current/bin/aboiteau"), "utf8")).toBe("fixture executable")
})
