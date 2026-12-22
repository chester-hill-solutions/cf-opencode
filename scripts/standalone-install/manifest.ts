import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { lstat, open, readdir } from "node:fs/promises"
import { basename, join, resolve } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { graphs, verifyMatrix } from "../portability/packages"
import { validateReleaseSignature, verifyReleaseSignature } from "./attestation"
import {
  componentsPath, notesPath, provenancePath, releaseDocumentPaths, sbomPath, validateReleaseDocuments,
  type ReleaseDocumentValidation,
} from "./release-documents"

type Artifact = { path: string; version: string; license: string }
export type BundleSpec = {
  version: string
  target: { os: "linux"; arch: "x64" | "arm64" }
  data: { min: number; max: number }
  files: Artifact[]
  dependencies: string[]
  capabilities: { enabled: string[]; disabled: string[] }
}
export type BundleManifest = Omit<BundleSpec, "files"> & {
  schemaVersion: 1
  files: (Artifact & { bytes: number; sha256: string })[]
}

function check(ok: boolean, field: string): asserts ok {
  if (!ok) throw new Error(`Invalid offline bundle: ${field}`)
}

function fields(value: object, names: string) {
  check(!!value && typeof value === "object" && !Array.isArray(value), "object")
  const keys = Object.keys(value)
  check(keys.length === names.split(" ").length && keys.sort().join(" ") === names, "fields")
}

function label(value: string) {
  check(typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.+-]{0,127}$/.test(value), "label")
}

function labels(values: string[]) {
  check(Array.isArray(values) && new Set(values).size === values.length, "declarations")
  values.forEach(label)
  return [...values].sort()
}

function metadata(spec: BundleSpec) {
  label(spec.version)
  fields(spec.target, "arch os")
  const { os, arch } = spec.target
  check(os === "linux" && (arch === "arm64" || arch === "x64"), "Linux target")
  fields(spec.data, "max min")
  const { min, max } = spec.data
  check(Number.isSafeInteger(min) && Number.isSafeInteger(max) && min >= 0 && min <= max, "data range")
  fields(spec.capabilities, "disabled enabled")
  const enabled = labels(spec.capabilities.enabled)
  const disabled = labels(spec.capabilities.disabled)
  check(!enabled.some(name => disabled.includes(name)), "conflicting capabilities")
  return { version: spec.version, target: { os, arch }, data: { min, max },
    dependencies: labels(spec.dependencies), capabilities: { enabled, disabled } }
}

// Walk the staged directory itself, never an unvalidated path from the manifest.
async function inventory(root: string, directory = "", paths = new Set<string>()) {
  check((await lstat(join(root, directory))).isDirectory(), "directory")
  for (const entry of await readdir(join(root, directory), { withFileTypes: true })) {
    check(/^[A-Za-z0-9@_][A-Za-z0-9_.@+-]*$/.test(entry.name), "path")
    const path = directory + entry.name
    check(path.length <= 512, "path length")
    if (entry.isDirectory()) {
      const count = paths.size
      await inventory(root, path + "/", paths)
      check(paths.size > count, "empty directory")
    } else {
      check(entry.isFile(), "regular file required")
      if (path !== "manifest.json") paths.add(path)
    }
  }
  return paths
}

async function withFile<T>(path: string, read: (file: Awaited<ReturnType<typeof open>>, bytes: number) => Promise<T>) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    check(info.isFile() && info.nlink === 1 && info.size > 0, "empty or linked file")
    return await read(file, info.size)
  } finally {
    await file.close()
  }
}

async function integrity(path: string) {
  return withFile(path, async (file, bytes) => {
    const hash = createHash("sha256")
    let count = 0
    const buffer = Buffer.alloc(Math.min(bytes, 1024 * 1024))
    while (count < bytes) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, bytes - count), count)
      check(bytesRead > 0, "truncated file")
      hash.update(buffer.subarray(0, bytesRead))
      count += bytesRead
    }
    check((await file.stat()).size === bytes, "changed size")
    return { bytes, sha256: hash.digest("hex") }
  })
}

// Reuse the package matrix even for flattened artifacts in a release directory.
function checkPin(file: Artifact, sha256: string) {
  for (const graph of graphs) {
    if (file.path === join(graph.root, "bun.lock")) check(sha256 === graph.lockSha256, "lock pin")
    for (const [asset, expected] of Object.entries(graph.assets)) {
      if (basename(asset) !== basename(file.path)) continue
      const name = asset.split("/dist/")[0]
      check(!!name && file.version === graph.allowed[name] && sha256 === expected, "package pin")
    }
  }
}

async function readDocument(root: string, path: string, maxBytes: number) {
  return withFile(join(root, path), async (file, bytes) => {
    check(bytes <= maxBytes, "document size")
    return file.readFile("utf8")
  })
}

async function readDocumentJson(root: string, path: string, maxBytes: number) {
  const text = await readDocument(root, path, maxBytes)
  try { return JSON.parse(text) as unknown }
  catch { throw new Error("Invalid offline bundle: release document") }
}

async function validateBundleDocuments(root: string, manifest: BundleManifest, required = false) {
  const present = releaseDocumentPaths.filter(path => manifest.files.some(file => file.path === path))
  if (!present.length) {
    check(!required, "release documents")
    return undefined
  }
  check(present.length === releaseDocumentPaths.length, "release documents")
  check(manifest.files.some(file => file.path === componentsPath), "release documents")
  const [provenance, sbom, components, notes] = await Promise.all([
    readDocumentJson(root, provenancePath, 64 * 1024),
    readDocumentJson(root, sbomPath, 256 * 1024),
    readDocumentJson(root, componentsPath, 64 * 1024),
    readDocument(root, notesPath, 16 * 1024),
  ])
  const result = validateReleaseDocuments({ manifest, provenance, sbom, components, notes })
  check(result.ok, "release documents: " + (result.errors[0] ?? "invalid"))
  return result
}

async function measure(root: string, spec: BundleSpec | BundleManifest, verify: boolean): Promise<BundleManifest> {
  verifyMatrix(graphs)
  const header = metadata(spec)
  check(Array.isArray(spec.files) && spec.files.length > 0, "file list")
  const paths = await inventory(root)
  const files: BundleManifest["files"] = []
  for (const file of spec.files) {
    fields(file, verify ? "bytes license path sha256 version" : "license path version")
    const { path, version, license } = file
    check(paths.delete(path), "missing or duplicate file")
    label(version)
    label(license)
    const actual = await integrity(join(root, path))
    if (verify) {
      check("bytes" in file && file.bytes === actual.bytes && "sha256" in file && file.sha256 === actual.sha256,
        "size or SHA-256 mismatch")
    }
    checkPin(file, actual.sha256)
    files.push({ path, version, license, ...actual })
  }
  check(paths.size === 0, "undeclared file")
  files.sort((a, b) => a.path < b.path ? -1 : 1)
  const manifest: BundleManifest = { schemaVersion: 1, ...header, files }
  await validateBundleDocuments(root, manifest)
  return manifest
}

/** Measure a private staging directory. The caller writes the returned manifest.json. */
export async function generateManifest(bundleDir: string, spec: BundleSpec) {
  return measure(resolve(bundleDir), spec, false)
}

/** Integrity only. Authenticate the release separately before executing any file.
 * The expected Linux architecture defaults to the verifier's architecture. */
export async function verifyBundle(bundleDir: string, arch: string = process.arch): Promise<BundleManifest> {
  const root = resolve(bundleDir)
  check((await lstat(root)).isDirectory(), "bundle root")
  const saved: BundleManifest = await withFile(join(root, "manifest.json"), async (file, size) => {
    check(size <= 1024 * 1024, "manifest size")
    return JSON.parse(await file.readFile("utf8"))
  })
  fields(saved, "capabilities data dependencies files schemaVersion target version")
  check(saved.schemaVersion === 1 && saved.target?.arch === arch, "schema or architecture")
  return measure(root, saved, true)
}

/** Read the exact manifest bytes after integrity verification for detached attestation checks. */
export async function readManifestBytes(bundleDir: string, manifest: BundleManifest) {
  const root = resolve(bundleDir)
  check((await lstat(root)).isDirectory(), "bundle root")
  const raw = await withFile(join(root, "manifest.json"), async (file, size) => {
    check(size <= 1024 * 1024, "manifest size")
    return file.readFile()
  })
  let parsed: unknown
  try { parsed = JSON.parse(raw.toString("utf8")) }
  catch { throw new Error("Invalid offline bundle: manifest") }
  check(isDeepStrictEqual(parsed, manifest), "manifest changed during verification")
  return new Uint8Array(raw)
}

export type ReleaseAttestationReport = {
  ok: true
  schemaVersion: 1
  version: string
  target: BundleSpec["target"]
  keyId: string
  algorithm: "ES256"
  issuedAt: string
  subjectDigest: string
  payloadDigest: string
  provenanceSha256: string
  sbomSha256: string
  notesSha256: string
}

/** Verify release integrity plus detached ES256 attestation and strict release documents. */
export async function verifyReleaseAttestation(options: {
  bundleDir: string
  manifest: BundleManifest
  signature: unknown
  trust: unknown
  now?: number
}): Promise<ReleaseAttestationReport> {
  const { bundleDir, manifest, signature, trust } = options
  check(!!manifest && typeof manifest === "object" && (manifest.target?.arch === "x64" || manifest.target?.arch === "arm64"),
    "manifest")
  const verified = await verifyBundle(bundleDir, manifest.target.arch)
  if (!isDeepStrictEqual(verified, manifest)) throw new Error("Release attestation refused: manifest mismatch")
  validateReleaseSignature(signature)
  const bytes = await readManifestBytes(bundleDir, verified)
  const signed = await verifyReleaseSignature({
    manifestBytes: bytes, signature, trust, ...(options.now === undefined ? {} : { now: options.now }),
  })
  const root = resolve(bundleDir)
  const validation: ReleaseDocumentValidation | undefined = await validateBundleDocuments(root, verified, true) as
    ReleaseDocumentValidation | undefined
  const provenance = validation?.provenance
  if (!provenance) throw new Error("Release attestation refused: missing release documents")
  const digestOf = (path: string) => {
    const file = verified.files.find(entry => entry.path === path)
    if (!file) throw new Error("Release attestation refused: missing release documents")
    return file.sha256
  }
  return {
    ok: true, schemaVersion: 1, version: verified.version, target: { ...verified.target },
    keyId: signed.keyId, algorithm: signed.algorithm, issuedAt: signed.issuedAt, subjectDigest: signed.subjectDigest,
    payloadDigest: provenance.integrity.payload.digest,
    provenanceSha256: digestOf(provenancePath), sbomSha256: digestOf(sbomPath), notesSha256: digestOf(notesPath),
  }
}
