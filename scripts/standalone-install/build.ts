import { createHash } from "node:crypto"
import { chmodSync, copyFileSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { auditNative } from "../portability/licenses"
import { execute, fingerprint, verifyExecutable } from "../portability/offline"
import { offlineCapabilities } from "./diagnostics"
import { generateManifest, verifyBundle } from "./manifest"
import { initialDataVersion } from "./release"
import {
  collectLockfileDigests, componentsPath, generateProvenance, generateReleaseNotes, generateSBOM, notesPath,
  provenancePath, releasePayloadDigest, sbomPath, serializeReleaseDocument, standalonePackageEntries,
  type ReleaseComponents, type ReleaseTarget,
} from "./release-documents"

const pins = standalonePackageEntries

// Audit this executable separately from the three-source disposable storage probe.
function inventory(meta: string) {
  const { inputs } = JSON.parse(readFileSync(meta, "utf8")) as { inputs: Record<string, unknown> }
  const packages = new Set<string>()
  const packageHashes: Record<string, string> = {}
  const seen = new Set<string>()
  for (const file of Object.keys(inputs)) {
    const match = file.match(/.*node_modules\/((?:@[^/]+\/)?[^/]+)\//)
    if (!match?.[1]) continue
    const pkg = file.slice(0, match[0].length)
    if (seen.has(pkg)) continue
    seen.add(pkg)
    const raw = readFileSync(join(pkg, "package.json"))
    const { name, version, license } = JSON.parse(raw.toString("utf8")) as { name: string; version: string; license: string }
    const entry = `${name}@${version} ${license}`
    if (name !== match[1] || !pins.has(entry)) throw new Error("Unreviewed package in installation graph")
    packages.add(entry)
    packageHashes[`${name}@${version}`] = createHash("sha256").update(raw).digest("hex")
  }
  if (packages.size !== pins.size) throw new Error("Review changed installation graph")
  return { packages: [...packages].sort(), packageHashes }
}

function sourceState() {
  const revision = execute("Source revision", "git", ["rev-parse", "HEAD"], { cwd: process.cwd() })
  if (!/^[0-9a-f]{40}$/.test(revision)) throw new Error("Missing source revision")
  const dirty = execute("Source status", "git", ["status", "--porcelain"], { cwd: process.cwd() })
  if (dirty) throw new Error("Build from a clean source tree")
  return { revision, cleanTree: true as const }
}

function glibcVersion() {
  const text = execute("glibc version", "getconf", ["GNU_LIBC_VERSION"])
  const match = text.match(/^glibc\s+(\d+\.\d+(?:\.\d+)?)$/)
  if (!match?.[1]) throw new Error("Unsupported glibc host")
  return match[1]
}

type StagedFile = { path: string; version: string; license: string; known?: { bytes: number; sha256: string } }

function stagedEntry(directory: string, file: StagedFile) {
  if (file.known) return { path: file.path, version: file.version, license: file.license, ...file.known }
  const bytes = readFileSync(join(directory, file.path))
  return {
    path: file.path, version: file.version, license: file.license,
    bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"),
  }
}

function buildCommands(releaseVersion: string) {
  const define = "INSTALL_VERSION=" + JSON.stringify(releaseVersion)
  return [
    `bun --no-env-file --no-install build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig --compile-executable-path <pinned-bun> --define import.meta.main=false --define ${define} --outfile bin/aboiteau scripts/standalone-install/cli.ts`,
    "readelf -d bin/aboiteau",
    "Generate components.json, sbom.cdx.json, RELEASE-NOTES.md, provenance.json and manifest.json from locked inputs",
  ]
}

async function build(directory: string, version: string) {
  const arch = process.arch
  if (process.platform !== "linux" || !["x64", "arm64"].includes(arch) || Bun.version !== "1.4.5")
    throw new Error("Build with the pinned Linux Bun 1.4.5 on the target architecture")
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Expected a numeric release triple")
  const target: ReleaseTarget = { os: "linux", arch: arch === "x64" ? "x64" : "arm64" }
  const bun = fingerprint(process.execPath)
  mkdirSync(directory, { mode: 0o700 })
  mkdirSync(join(directory, "bin"), { mode: 0o700 })
  const binary = join(directory, "bin/aboiteau")
  const meta = join(directory, "inputs.json")
  execute("Build installer", process.execPath, [
    "--no-env-file", "--no-install", "build", "--compile", "--no-compile-autoload-dotenv",
    "--no-compile-autoload-bunfig", "--compile-executable-path", process.execPath,
    "--define", "import.meta.main=false", "--define", `INSTALL_VERSION=${JSON.stringify(version)}`,
    "--metafile=" + meta, "--outfile=" + binary, "scripts/standalone-install/cli.ts",
  ])
  verifyExecutable(process.execPath, bun)
  chmodSync(binary, 0o700)
  const digest = fingerprint(binary)
  auditNative(execute("ELF inspection", "readelf", ["-d", binary]), "aboiteau")
  const { packages, packageHashes } = inventory(meta)
  unlinkSync(meta)
  const notices = [
    ["LICENSE", "LICENSE", "MIT"],
    ["node_modules/zod/LICENSE", "LICENSE-zod", "MIT"],
    ["node_modules/@opentelemetry/api/LICENSE", "LICENSE-otel", "Apache-2.0"],
    ["node_modules/jose/LICENSE.md", "LICENSE-jose", "MIT"],
  ] as const
  for (const [source, path] of notices) copyFileSync(source, join(directory, path))
  const sqliteVersion = process.versions.sqlite
  if (!sqliteVersion) throw new Error("Missing SQLite version")
  const components: ReleaseComponents = {
    bun: { version: Bun.version, sha256: bun, license: "MIT", thirdPartyNotices: "review pending" },
    host: "glibc",
    sqlite: { version: sqliteVersion, license: "public domain" },
    packages,
    packageHashes,
  }
  writeFileSync(join(directory, componentsPath), JSON.stringify(components, null, 2))
  const data = { min: initialDataVersion, max: initialDataVersion }
  const sbom = generateSBOM({
    version, target, executableSha256: digest, components, timestamp: new Date().toISOString(),
  })
  writeFileSync(join(directory, sbomPath), serializeReleaseDocument(sbom))
  const notes = generateReleaseNotes({
    version, target, data, capabilities: offlineCapabilities,
    humanNotes: "Offline standalone fixture release built from a clean reviewed source revision. No outbound services are enabled; this build does not represent a production signing key.",
    securityFixes: ["None recorded for this release."],
  })
  writeFileSync(join(directory, notesPath), notes)
  const payloadEntries = [
    stagedEntry(directory, {
      path: "bin/aboiteau", version, license: "see-components", known: { bytes: lstatSync(binary).size, sha256: digest },
    }),
    stagedEntry(directory, { path: componentsPath, version, license: "MIT" }),
    ...notices.map(([, path, license]) => stagedEntry(directory, { path, version, license })),
    stagedEntry(directory, { path: sbomPath, version, license: "MIT" }),
    stagedEntry(directory, { path: notesPath, version, license: "MIT" }),
  ]
  const provenance = generateProvenance({
    version, target, source: sourceState(), components, glibcVersion: glibcVersion(),
    commands: buildCommands(version), lockfiles: collectLockfileDigests(),
    payloadDigest: releasePayloadDigest(payloadEntries),
    reproducibility: { status: "not_run", note: "Single builder invocation; no second-build byte comparison performed" },
  })
  writeFileSync(join(directory, provenancePath), serializeReleaseDocument(provenance))
  const manifest = await generateManifest(directory, {
    version, target, data,
    dependencies: [],
    capabilities: offlineCapabilities,
    files: [
      ...payloadEntries.map(({ path, version: fileVersion, license }) => ({ path, version: fileVersion, license })),
      { path: provenancePath, version, license: "MIT" },
    ],
  })
  writeFileSync(join(directory, "manifest.json"), JSON.stringify(manifest, null, 2))
  await verifyBundle(directory)
  console.log(JSON.stringify({ version, arch, bun, executable: digest }))
}

const [, , directory, version, extra] = process.argv
if (!directory || !version || extra !== undefined || process.getuid?.() === 0)
  throw new Error("Usage as unprivileged builder: bun scripts/standalone-install/build.ts NEW_DIRECTORY VERSION")
await build(resolve(directory), version)
