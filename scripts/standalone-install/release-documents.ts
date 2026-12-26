import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { z } from "zod"
import { graphs, verifyMatrix } from "../portability/packages"

export const releaseDocumentPaths = ["provenance.json", "sbom.cdx.json", "RELEASE-NOTES.md"] as const
export const provenancePath = "provenance.json"
export const sbomPath = "sbom.cdx.json"
export const notesPath = "RELEASE-NOTES.md"
export const componentsPath = "components.json"

export type StandalonePackage = {
  name: string
  version: string
  license: string
  /** Runtime dependencies must match the package matrix; dev pins must not drift from it. */
  matrix: "runtime" | "dev"
}
// Exact package/license pins bundled into the standalone executable graph.
export const standalonePackages: readonly StandalonePackage[] = Object.freeze([
  { name: "@chester-hill-solutions/encoding", version: "0.1.0", license: "MIT", matrix: "runtime" },
  { name: "@chester-hill-solutions/telemetry", version: "0.1.0", license: "MIT", matrix: "runtime" },
  { name: "@chester-hill-solutions/vault", version: "0.11.0", license: "MIT", matrix: "runtime" },
  { name: "@opentelemetry/api", version: "1.10.0", license: "Apache-2.0", matrix: "dev" },
  { name: "jose", version: "6.2.17", license: "MIT", matrix: "runtime" },
  { name: "zod", version: "4.6.7", license: "MIT", matrix: "runtime" },
])
export const standalonePackageEntries: ReadonlySet<string> = new Set(
  standalonePackages.map(item => `${item.name}@${item.version} ${item.license}`),
)

const sbomScope = "offline standalone release bundle: compiled executable, builder runtime and reviewed package inventory"
const sbomLimits = "Package hashes cover package.json metadata; SQLite hash is not recorded; Bun third-party notices review pending; compiled binary is not rescanned"

const label = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.+-]{0,127}$/)
const hex64 = z.string().regex(/^[0-9a-f]{64}$/)
const revision = z.string().regex(/^[0-9a-f]{40}$/)
const iso = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  .refine(value => !Number.isNaN(Date.parse(value)))
const target = z.strictObject({ os: z.literal("linux"), arch: z.enum(["x64", "arm64"]) })
const credential = /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:authorization|set-cookie|cookie)\s*:|\bbearer\s+\S+|\b(?:sk-|sk_|gh[pousr]_|github_pat_|xox[baprs]-|ska_v1_)[a-z0-9_.-]{8,})/i

function commandText(value: string) {
  return !/[\r\n\0]/.test(value) && !credential.test(value)
}

const command = z.string().min(1).max(300).refine(commandText)
const provenanceSchema = z.strictObject({
  schemaVersion: z.literal(1),
  release: z.strictObject({ version: label }),
  target,
  source: z.strictObject({ revision, cleanTree: z.literal(true) }),
  builder: z.strictObject({
    bun: z.strictObject({ version: label, executableSha256: hex64 }),
    sqlite: z.strictObject({ version: label }),
    glibc: z.strictObject({ version: z.string().regex(/^\d+\.\d+(?:\.\d+)?$/) }),
  }),
  build: z.strictObject({
    recipe: z.string().regex(/^standalone-install\/v1$/),
    commands: z.array(command).min(1).max(32),
  }),
  lockfiles: z.array(z.strictObject({
    path: z.string().regex(/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/).max(128),
    sha256: hex64,
  })).min(1).max(16),
  integrity: z.strictObject({
    manifestFile: z.literal("manifest.json"),
    payload: z.strictObject({ algorithm: z.literal("sha256"), digest: hex64 }),
  }),
  reproducibility: z.strictObject({
    status: z.enum(["not_run", "verified", "failed"]),
    referenceExecutableSha256: hex64.optional(),
    note: z.string().min(1).max(300).refine(commandText),
  }).optional(),
}).superRefine((value, ctx) => {
  const reproducibility = value.reproducibility
  if (!reproducibility) return
  if (reproducibility.status === "verified" && !reproducibility.referenceExecutableSha256) {
    ctx.addIssue({ code: "custom", message: "verified reproducibility requires reference digest", path: ["reproducibility"] })
  }
  if (reproducibility.status === "not_run" && reproducibility.referenceExecutableSha256) {
    ctx.addIssue({ code: "custom", message: "not_run reproducibility cannot claim a reference digest", path: ["reproducibility"] })
  }
})

const license = z.union([
  z.strictObject({ license: z.strictObject({ id: z.string().regex(/^[A-Za-z0-9.+-]{1,64}$/) }) }),
  z.strictObject({ license: z.strictObject({ name: z.string().min(1).max(64).refine(commandText) }) }),
])
const hash = z.strictObject({ alg: z.literal("SHA-256"), content: hex64 })
const property = z.strictObject({
  name: z.string().regex(/^aboiteau:[A-Za-z0-9._-]{1,64}$/),
  value: z.string().min(1).max(500).refine(commandText),
})
function uniqueProperties(properties: { name: string }[] | undefined, path: Array<string | number>,
  ctx: z.RefinementCtx) {
  const names = properties?.map(entry => entry.name) ?? []
  if (new Set(names).size !== names.length) {
    ctx.addIssue({ code: "custom", message: "duplicate property", path })
  }
}

const component = z.strictObject({
  type: z.enum(["application", "library"]),
  "bom-ref": z.string().min(1).max(160).regex(/^[A-Za-z0-9][A-Za-z0-9@._/+:-]{0,159}$/),
  name: z.string().min(1).max(128).refine(commandText),
  version: label,
  licenses: z.array(license).length(1),
  hashes: z.array(hash).length(1).optional(),
  properties: z.array(property).min(1).max(16).optional(),
}).superRefine((value, ctx) => uniqueProperties(value.properties, ["properties"], ctx))
const sbomSchema = z.strictObject({
  bomFormat: z.literal("CycloneDX"),
  specVersion: z.literal("1.5"),
  serialNumber: z.string().regex(/^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i),
  version: z.literal(1),
  metadata: z.strictObject({
    timestamp: iso,
    tools: z.strictObject({ components: z.array(component).min(1).max(4) }),
    component,
    properties: z.array(property).min(1).max(16),
  }),
  components: z.array(component).min(3).max(64),
}).superRefine((value, ctx) => uniqueProperties(value.metadata.properties, ["metadata", "properties"], ctx))
const componentsSchema = z.strictObject({
  bun: z.strictObject({
    version: label, sha256: hex64, license: label, thirdPartyNotices: z.string().min(1).max(64).refine(commandText),
  }),
  host: z.literal("glibc"),
  sqlite: z.strictObject({ version: label, license: z.string().min(1).max(64).refine(commandText) }),
  packages: z.array(z.string().regex(/^(?:@[a-z0-9-]+\/)?[a-z0-9-]+@\d+\.\d+\.\d+ \S+$/)).min(1).max(32),
  packageHashes: z.record(z.string().regex(/^(?:@[a-z0-9-]+\/)?[a-z0-9-]+@\d+\.\d+\.\d+$/), hex64),
})

export type ReleaseProvenance = z.infer<typeof provenanceSchema>
export type ReleaseSbom = z.infer<typeof sbomSchema>
export type ReleaseComponents = z.infer<typeof componentsSchema>
export type ReleaseTarget = z.infer<typeof target>
export type PayloadFile = { path: string; bytes: number; sha256: string }
export type ReleaseManifestView = {
  version: string
  target: ReleaseTarget
  data: { min: number; max: number }
  capabilities: { enabled: string[]; disabled: string[] }
  dependencies: string[]
  files: (PayloadFile & { version: string; license: string })[]
}

type ParseResult<T> = { value: T; errors: [] } | { value?: undefined; errors: string[] }

function parseSchema<T>(schema: z.ZodType<T>, value: unknown, name: string): ParseResult<T> {
  const result = schema.safeParse(value)
  if (result.success) return { value: result.data, errors: [] }
  const errors = result.error.issues.map(issue => `${name}.${issue.path.join(".") || "root"}:${issue.code}`)
  return { errors: [...new Set(errors)].slice(0, 16) }
}

function sortedLabels(values: readonly string[]) {
  return [...new Set(values)].sort().join(", ")
}

/** Canonical digest of manifest payload entries excluding the manifest and provenance themselves. */
export function releasePayloadDigest(files: readonly PayloadFile[]) {
  const entries = files
    .filter(file => file.path !== "manifest.json" && file.path !== provenancePath)
    .map(file => ({ path: file.path, bytes: file.bytes, sha256: file.sha256 }))
    .sort((a, b) => a.path < b.path ? -1 : 1)
  const hash = createHash("sha256")
  for (const entry of entries) hash.update(`${entry.path}\0${entry.bytes}\0${entry.sha256}\n`)
  return hash.digest("hex")
}

export function serializeReleaseDocument(value: unknown) {
  return JSON.stringify(value, null, 2) + "\n"
}

export function generateSBOM(options: {
  version: string
  target: ReleaseTarget
  executableSha256: string
  components: ReleaseComponents
  timestamp: string
}) {
  const { version, target: releaseTarget, executableSha256, components, timestamp } = options
  const digest = createHash("sha256").update(`${version}:${releaseTarget.arch}:${executableSha256}`).digest("hex")
  const serial = `urn:uuid:${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`
  const packageComponents = standalonePackages.map(item => {
    const key = `${item.name}@${item.version}`
    return {
      type: "library" as const,
      "bom-ref": `pkg/${key}`,
      name: item.name,
      version: item.version,
      licenses: [{ license: { id: item.license } }],
      hashes: [{ alg: "SHA-256" as const, content: components.packageHashes[key] ?? "" }],
      properties: [
        { name: "aboiteau:hashScope", value: "package.json" },
        { name: "aboiteau:releaseInput", value: "standalone-package-pin" },
      ],
    }
  })
  const sbom = {
    bomFormat: "CycloneDX" as const,
    specVersion: "1.5" as const,
    serialNumber: serial,
    version: 1 as const,
    metadata: {
      timestamp,
      tools: {
        components: [{
          type: "application" as const,
          "bom-ref": "generator/standalone-builder",
          name: "aboiteau-standalone-builder",
          version: "1",
          licenses: [{ license: { id: "MIT" } }],
          properties: [{ name: "aboiteau:generator", value: "standalone-install/release-documents" }],
        }],
      },
      component: {
        type: "application" as const,
        "bom-ref": "aboiteau",
        name: "aboiteau",
        version,
        licenses: [{ license: { id: "MIT" } }],
        properties: [{ name: "aboiteau:role", value: "standalone-release" }],
      },
      properties: [
        { name: "aboiteau:scope", value: sbomScope },
        { name: "aboiteau:limits", value: sbomLimits },
        { name: "aboiteau:target", value: `linux/${releaseTarget.arch}` },
      ],
    },
    components: [
      {
        type: "application" as const,
        "bom-ref": "bin/aboiteau",
        name: "aboiteau",
        version,
        licenses: [{ license: { id: "MIT" } }],
        hashes: [{ alg: "SHA-256" as const, content: executableSha256 }],
        properties: [{ name: "aboiteau:path", value: "bin/aboiteau" }],
      },
      {
        type: "application" as const,
        "bom-ref": "builder/bun",
        name: "Bun",
        version: components.bun.version,
        licenses: [{ license: { id: components.bun.license } }],
        hashes: [{ alg: "SHA-256" as const, content: components.bun.sha256 }],
        properties: [
          { name: "aboiteau:role", value: "builder-runtime" },
          { name: "aboiteau:thirdPartyNotices", value: components.bun.thirdPartyNotices },
        ],
      },
      {
        type: "library" as const,
        "bom-ref": "library/sqlite",
        name: "SQLite",
        version: components.sqlite.version,
        licenses: [{ license: { name: components.sqlite.license } }],
        properties: [
          { name: "aboiteau:role", value: "embedded-database" },
          { name: "aboiteau:hash", value: "not-recorded" },
        ],
      },
      ...packageComponents,
    ],
  }
  return sbomSchema.parse(sbom)
}

export function generateReleaseNotes(options: {
  version: string
  target: ReleaseTarget
  data: { min: number; max: number }
  capabilities: { enabled: string[]; disabled: string[] }
  humanNotes: string
  securityFixes: string[]
}) {
  const fixes = options.securityFixes.length ? options.securityFixes : ["None recorded for this release."]
  return [
    `# Aboiteau standalone release ${options.version}`,
    "",
    `- Target: linux/${options.target.arch}`,
    `- Data compatibility: ${options.data.min} to ${options.data.max}`,
    `- Capabilities enabled: ${sortedLabels(options.capabilities.enabled)}`,
    `- Capabilities disabled: ${sortedLabels(options.capabilities.disabled)}`,
    "",
    "## Notes",
    "",
    options.humanNotes.trim(),
    "",
    "## Security fixes",
    "",
    ...fixes.map(line => `- ${line.trim()}`),
    "",
  ].join("\n")
}

export function generateProvenance(options: {
  version: string
  target: ReleaseTarget
  source: { revision: string; cleanTree: true }
  components: ReleaseComponents
  glibcVersion: string
  commands: string[]
  lockfiles: { path: string; sha256: string }[]
  payloadDigest: string
  reproducibility?: ReleaseProvenance["reproducibility"]
}) {
  const provenance = {
    schemaVersion: 1 as const,
    release: { version: options.version },
    target: options.target,
    source: options.source,
    builder: {
      bun: { version: options.components.bun.version, executableSha256: options.components.bun.sha256 },
      sqlite: { version: options.components.sqlite.version },
      glibc: { version: options.glibcVersion },
    },
    build: { recipe: "standalone-install/v1", commands: options.commands },
    lockfiles: [...options.lockfiles].sort((a, b) => a.path < b.path ? -1 : 1),
    integrity: {
      manifestFile: "manifest.json" as const,
      payload: { algorithm: "sha256" as const, digest: options.payloadDigest },
    },
    ...(options.reproducibility ? { reproducibility: options.reproducibility } : {}),
  }
  return provenanceSchema.parse(provenance)
}

export function lockfilePins() {
  return new Map(graphs.map(graph => [
    graph.root === "." ? "bun.lock" : `${graph.root}/bun.lock`,
    graph.lockSha256,
  ]))
}

export function collectLockfileDigests(root = process.cwd()) {
  verifyMatrix(graphs)
  const pins = lockfilePins()
  const entries = [...pins.entries()].map(([path, pin]) => {
    let data: Buffer
    try { data = readFileSync(join(root, path)) }
    catch { throw new Error("Lockfile unavailable for provenance") }
    const sha256 = createHash("sha256").update(data).digest("hex")
    if (sha256 !== pin) throw new Error("Lockfile pin mismatch for provenance")
    return { path, sha256 }
  })
  return entries.sort((a, b) => a.path < b.path ? -1 : 1)
}

type PackageDetail = { key: string; name: string; version: string; license: string }

function parsePackageEntry(entry: string): PackageDetail | undefined {
  const match = entry.match(/^((?:@[a-z0-9-]+\/)?[a-z0-9-]+)@(\d+\.\d+\.\d+) (\S+)$/)
  if (!match?.[1] || !match[2] || !match[3]) return undefined
  return { key: `${match[1]}@${match[2]}`, name: match[1], version: match[2], license: match[3] }
}

function sortedPackageKeys(entries: readonly string[]) {
  return entries.map(entry => parsePackageEntry(entry)?.key ?? "").sort((a, b) => a < b ? -1 : 1)
}

function checkProvenanceMatrix(provenance: ReleaseProvenance, manifest: ReleaseManifestView) {
  const errors: string[] = []
  if (provenance.release.version !== manifest.version) errors.push("provenance version")
  if (provenance.target.arch !== manifest.target.arch || provenance.target.os !== manifest.target.os) {
    errors.push("provenance target")
  }
  const expectedDigest = releasePayloadDigest(manifest.files)
  if (provenance.integrity.payload.digest !== expectedDigest) errors.push("provenance payload digest")
  const pins = lockfilePins()
  const expectedPaths = [...pins.keys()].sort()
  const actualPaths = provenance.lockfiles.map(lockfile => lockfile.path)
  const exactPaths = actualPaths.length === expectedPaths.length &&
    actualPaths.every((path, index) => path === expectedPaths[index])
  if (!exactPaths || new Set(actualPaths).size !== actualPaths.length) errors.push("provenance lockfiles")
  for (const lockfile of provenance.lockfiles) {
    if (pins.get(lockfile.path) !== lockfile.sha256) errors.push("provenance lockfile pin")
  }
  return errors
}

function checkComponentsShape(components: ReleaseComponents) {
  const errors: string[] = []
  const keys = Object.keys(components.packageHashes).sort((a, b) => a < b ? -1 : 1)
  if (keys.join("\n") !== sortedPackageKeys(components.packages).join("\n")) errors.push("components package hashes")
  if (components.packages.length !== standalonePackages.length) errors.push("components package count")
  for (const item of standalonePackages) {
    const entry = `${item.name}@${item.version} ${item.license}`
    if (!components.packages.includes(entry)) errors.push("components package pin")
  }
  return errors
}

function checkProvenanceComponents(provenance: ReleaseProvenance, components: ReleaseComponents) {
  const errors: string[] = []
  if (provenance.builder.bun.version !== components.bun.version ||
    provenance.builder.bun.executableSha256 !== components.bun.sha256) errors.push("provenance builder bun")
  if (provenance.builder.sqlite.version !== components.sqlite.version) errors.push("provenance builder sqlite")
  return errors
}

function firstLicense(component: ReleaseSbom["components"][number]) {
  const entry = component.licenses[0]?.license
  if (!entry) return undefined
  return "id" in entry ? entry.id : entry.name
}

function componentByRef(sbom: ReleaseSbom, ref: string) {
  return sbom.components.find(component => component["bom-ref"] === ref)
}

type ExpectedProperty = { name: string; value: string }

function propertiesExact(properties: readonly { name: string; value: string }[] | undefined,
  expected: readonly ExpectedProperty[]) {
  if (!properties || properties.length !== expected.length) return false
  const values = new Map<string, string>()
  for (const entry of properties) {
    if (values.has(entry.name)) return false
    values.set(entry.name, entry.value)
  }
  return expected.every(item => values.get(item.name) === item.value)
}

function propertiesMatch(component: ReleaseSbom["components"][number] | undefined,
  expected: readonly ExpectedProperty[]) {
  return propertiesExact(component?.properties, expected)
}

function checkSbomProperties(sbom: ReleaseSbom, manifest: ReleaseManifestView, errors: string[]) {
  const target = `linux/${manifest.target.arch}`
  const expected: ExpectedProperty[] = [
    { name: "aboiteau:scope", value: sbomScope },
    { name: "aboiteau:limits", value: sbomLimits },
    { name: "aboiteau:target", value: target },
  ]
  if (!propertiesExact(sbom.metadata.properties, expected)) errors.push("sbom properties")
  const targetProperty = sbom.metadata.properties.find(item => item.name === "aboiteau:target")
  if (targetProperty?.value !== target) errors.push("sbom target")
}

function checkSbomGenerator(sbom: ReleaseSbom, errors: string[]) {
  const generator = sbom.metadata.tools.components[0]
  const valid = sbom.metadata.tools.components.length === 1 && generator?.name === "aboiteau-standalone-builder" &&
    generator.version === "1" && generator.type === "application" && generator.hashes === undefined &&
    propertiesMatch(generator, [{ name: "aboiteau:generator", value: "standalone-install/release-documents" }])
  if (!valid) errors.push("sbom generator")
}

function checkSbomHead(sbom: ReleaseSbom, manifest: ReleaseManifestView) {
  const errors: string[] = []
  const releaseMatches = sbom.metadata.component.version === manifest.version &&
    sbom.metadata.component.name === "aboiteau" && sbom.metadata.component.hashes === undefined
  if (!releaseMatches) errors.push("sbom release")
  if (!propertiesMatch(sbom.metadata.component, [{ name: "aboiteau:role", value: "standalone-release" }])) {
    errors.push("sbom component properties")
  }
  checkSbomProperties(sbom, manifest, errors)
  checkSbomGenerator(sbom, errors)
  return errors
}

function builderMatches(component: ReleaseSbom["components"][number] | undefined,
  expected: { name: string; version: string; license: string; hash?: string; properties: readonly ExpectedProperty[] }) {
  const { name, version, license, hash, properties } = expected
  if (!component || component.name !== name || component.version !== version || firstLicense(component) !== license) {
    return false
  }
  if (!propertiesMatch(component, properties)) return false
  if (hash === undefined) return component.hashes === undefined
  return component.hashes?.length === 1 && component.hashes[0]?.content === hash
}

function checkSbomBuilder(sbom: ReleaseSbom, provenance: ReleaseProvenance, components: ReleaseComponents) {
  const errors: string[] = []
  const bun = componentByRef(sbom, "builder/bun")
  const sqlite = componentByRef(sbom, "library/sqlite")
  const bunMatches = builderMatches(bun, {
    name: "Bun", version: components.bun.version, license: components.bun.license, hash: components.bun.sha256,
    properties: [
      { name: "aboiteau:role", value: "builder-runtime" },
      { name: "aboiteau:thirdPartyNotices", value: components.bun.thirdPartyNotices },
    ],
  })
  if (!bunMatches) errors.push("sbom bun")
  const sqliteMatches = builderMatches(sqlite, {
    name: "SQLite", version: components.sqlite.version, license: components.sqlite.license,
    properties: [
      { name: "aboiteau:role", value: "embedded-database" },
      { name: "aboiteau:hash", value: "not-recorded" },
    ],
  })
  if (!sqliteMatches) errors.push("sbom sqlite")
  if (provenance.builder.bun.version !== bun?.version || provenance.builder.sqlite.version !== sqlite?.version) {
    errors.push("sbom provenance builder")
  }
  return errors
}

function packageComponentMatches(component: ReleaseSbom["components"][number] | undefined,
  item: StandalonePackage, components: ReleaseComponents) {
  const key = `${item.name}@${item.version}`
  return builderMatches(component, {
    name: item.name, version: item.version, license: item.license,
    hash: components.packageHashes[key],
    properties: [
      { name: "aboiteau:hashScope", value: "package.json" },
      { name: "aboiteau:releaseInput", value: "standalone-package-pin" },
    ],
  })
}

function matrixPinMatches(item: StandalonePackage, pin: string | undefined) {
  if (item.matrix === "runtime") return pin === item.version
  return pin === undefined || pin === item.version
}

function checkSbomPackages(sbom: ReleaseSbom, components: ReleaseComponents) {
  const errors: string[] = []
  const rootGraph = graphs.find(graph => graph.root === ".")
  if (!rootGraph) errors.push("package matrix")
  const expectedRefs = new Set(standalonePackages.map(item => `pkg/${item.name}@${item.version}`))
  for (const item of standalonePackages) {
    const key = `${item.name}@${item.version}`
    const component = componentByRef(sbom, `pkg/${key}`)
    if (!matrixPinMatches(item, rootGraph?.allowed[item.name])) errors.push("package matrix")
    if (!packageComponentMatches(component, item, components)) errors.push("sbom package")
  }
  const packageRefs = sbom.components.filter(component => component["bom-ref"]?.startsWith("pkg/"))
  if (packageRefs.length !== expectedRefs.size || packageRefs.some(component => !expectedRefs.has(component["bom-ref"]))) {
    errors.push("sbom package set")
  }
  return errors
}

function executableMatches(component: ReleaseSbom["components"][number] | undefined,
  executable: ReleaseManifestView["files"][number] | undefined, releaseVersion: string) {
  if (!component || !executable) return false
  return component.name === "aboiteau" && component.version === releaseVersion &&
    component.hashes?.length === 1 && component.hashes[0]?.content === executable.sha256 &&
    propertiesMatch(component, [{ name: "aboiteau:path", value: "bin/aboiteau" }])
}

function checkSbomComponents(sbom: ReleaseSbom, manifest: ReleaseManifestView, provenance: ReleaseProvenance,
  components: ReleaseComponents) {
  const errors = [...checkSbomHead(sbom, manifest), ...checkSbomBuilder(sbom, provenance, components)]
  const refs = sbom.components.map(component => component["bom-ref"])
  if (new Set(refs).size !== refs.length) errors.push("sbom duplicate component")
  const executable = manifest.files.find(file => file.path === "bin/aboiteau")
  if (!executableMatches(componentByRef(sbom, "bin/aboiteau"), executable, manifest.version)) errors.push("sbom executable")
  errors.push(...checkSbomPackages(sbom, components))
  if (sbom.components.length !== 3 + standalonePackages.length) errors.push("sbom component count")
  const reproducibility = provenance.reproducibility
  if (reproducibility?.status === "verified" && reproducibility.referenceExecutableSha256 !== executable?.sha256) {
    errors.push("provenance reproducibility")
  }
  return errors
}

function checkNotesHeader(lines: string[], manifest: ReleaseManifestView) {
  const errors: string[] = []
  const expected: Array<[string, string]> = [
    [`# Aboiteau standalone release ${manifest.version}`, "notes version"],
    [`- Target: linux/${manifest.target.arch}`, "notes target"],
    [`- Data compatibility: ${manifest.data.min} to ${manifest.data.max}`, "notes data compatibility"],
    [`- Capabilities enabled: ${sortedLabels(manifest.capabilities.enabled)}`, "notes enabled capabilities"],
    [`- Capabilities disabled: ${sortedLabels(manifest.capabilities.disabled)}`, "notes disabled capabilities"],
  ]
  const required = [...expected.map(entry => entry[0]), "## Notes", "## Security fixes"]
  const labels = [...expected.map(entry => entry[1]), "notes ## Notes", "notes ## Security fixes"]
  required.forEach((line, index) => {
    if (lines.filter(entry => entry === line).length !== 1) errors.push(labels[index] ?? "notes heading")
  })
  return errors
}

function checkNotesSections(lines: string[], errors: string[]) {
  const notesIndex = lines.indexOf("## Notes")
  const fixesIndex = lines.indexOf("## Security fixes")
  if (notesIndex < 0 || fixesIndex < 0) return
  const body = lines.slice(notesIndex + 1, fixesIndex).filter(line => line.trim())
  if (body.length === 0 || body.some(line => line.startsWith("- "))) errors.push("notes body")
  const fixes = lines.slice(fixesIndex + 1).filter(line => line.trim())
  const invalidFix = (line: string) => !line.startsWith("- ") || line.length <= 2 || line.length > 400
  if (fixes.length === 0 || fixes.some(invalidFix)) errors.push("notes security fixes")
}

function checkNotes(notes: unknown, manifest: ReleaseManifestView) {
  if (typeof notes !== "string") return ["notes type"]
  const errors: string[] = []
  if (notes.length > 8192 || /[\r\0]/.test(notes)) errors.push("notes size")
  if (credential.test(notes)) errors.push("notes credential")
  const lines = notes.split("\n")
  errors.push(...checkNotesHeader(lines, manifest))
  checkNotesSections(lines, errors)
  return errors
}

export type ReleaseDocumentValidation = {
  ok: boolean
  errors: string[]
  provenance?: ReleaseProvenance
  sbom?: ReleaseSbom
  components?: ReleaseComponents
}

export function validateReleaseDocuments(input: {
  manifest: ReleaseManifestView
  provenance: unknown
  sbom: unknown
  notes: unknown
  components: unknown
}): ReleaseDocumentValidation {
  const provenance = parseSchema(provenanceSchema, input.provenance, "provenance")
  const sbom = parseSchema(sbomSchema, input.sbom, "sbom")
  const components = parseSchema(componentsSchema, input.components, "components")
  const errors = [...provenance.errors, ...sbom.errors, ...components.errors]
  const manifestFiles = new Set(input.manifest.files.map(file => file.path))
  for (const required of [...releaseDocumentPaths, componentsPath]) {
    if (!manifestFiles.has(required)) errors.push("manifest missing " + required)
  }
  if (!provenance.value || !sbom.value || !components.value) return { ok: false, errors }
  errors.push(...checkComponentsShape(components.value))
  errors.push(...checkProvenanceMatrix(provenance.value, input.manifest))
  errors.push(...checkProvenanceComponents(provenance.value, components.value))
  errors.push(...checkSbomComponents(sbom.value, input.manifest, provenance.value, components.value))
  errors.push(...checkNotes(input.notes, input.manifest))
  const serialized = [provenance.value, sbom.value, components.value, input.notes].map(value =>
    typeof value === "string" ? value : JSON.stringify(value)).join("\n")
  if (credential.test(serialized)) errors.push("release documents credential")
  const unique = [...new Set(errors)].slice(0, 16)
  return unique.length ? { ok: false, errors: unique } : {
    ok: true, errors: [], provenance: provenance.value, sbom: sbom.value, components: components.value,
  }
}
