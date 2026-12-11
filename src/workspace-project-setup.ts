import { createHash } from "node:crypto"
import { Buffer } from "node:buffer"

export interface WorkspaceProjectSetupProfile {
  schemaVersion: 1
  source: WorkspaceProjectSetupSource
  checker: WorkspaceProjectSetupChecker
  registry: string
  cache: WorkspaceProjectSetupCache
}
export interface WorkspaceProjectSetupSource {
  repository: string
  commit: string
  tree: string
  manifestSHA256: string
  lockfileSHA256: string
}
export interface WorkspaceProjectSetupChecker {
  imageID: string
  platform: "linux/amd64"
  bunVersion: "1.4.5"
}
export interface WorkspaceProjectSetupCache { sha256: string; bytes: number }
export interface WorkspaceProjectSetupPackage { name: string; version: string }
export interface WorkspaceProjectSetupInput { packages: WorkspaceProjectSetupPackage[] }

export const WORKSPACE_PROJECT_SETUP_GUEST_EXIT = {
  frame: 120,
  runtime: 121,
  cache_unpack: 122,
  frozen_install: 123,
  verify_outputs: 124,
} as const
export type WorkspaceProjectSetupGuestFailureStage = keyof typeof WORKSPACE_PROJECT_SETUP_GUEST_EXIT

export const WORKSPACE_PROJECT_SETUP_LIMITS = {
  manifestBytes: 64 * 1024,
  lockfileBytes: 256 * 1024,
  packages: 256,
  cacheBytes: 384 * 1024 * 1024,
} as const

const inputError = () => new Error("Committed project setup profile or dependency graph is unsupported.")
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const digest = /^[a-f0-9]{64}$/
const packageName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const exactVersion = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const range = /^[0-9A-Za-z.*+^~<>=| -]+$/
const dependencyFields = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const
type DependencyField = typeof dependencyFields[number]

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw inputError()
  return value as Record<string, unknown>
}
function exactObject(value: unknown, keys: readonly string[]): Record<string, unknown> {
  const result = object(value)
  if (Object.keys(result).length !== keys.length || keys.some(key => !Object.hasOwn(result, key))) throw inputError()
  return result
}
function safeRepository(value: unknown): value is string {
  if (typeof value !== "string") return false
  try {
    const url = new URL(value)
    return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash &&
      url.hostname === "github.com" && /^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?$/.test(url.pathname)
  } catch { return false }
}
function safeRegistry(value: unknown): value is string {
  if (value === "https://registry.npmjs.org") return true
  if (typeof value !== "string" || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(value)) return false
  const port = Number(value.slice(value.lastIndexOf(":") + 1))
  return port <= 65535
}

export function parseWorkspaceProjectSetupProfile(raw: unknown): WorkspaceProjectSetupProfile {
  const profile = exactObject(raw, ["schemaVersion", "source", "checker", "registry", "cache"])
  if (profile.schemaVersion !== 1 || !safeRegistry(profile.registry)) throw inputError()
  return {
    schemaVersion: 1,
    source: parseSource(profile.source),
    checker: parseChecker(profile.checker),
    registry: profile.registry,
    cache: parseCache(profile.cache),
  }
}

function parseSource(value: unknown): WorkspaceProjectSetupSource {
  const source = exactObject(value, ["repository", "commit", "tree", "manifestSHA256", "lockfileSHA256"])
  if (!safeRepository(source.repository) || !isCommitTree(source.commit, source.tree) ||
    !isDigest(source.manifestSHA256) || !isDigest(source.lockfileSHA256)) throw inputError()
  return { repository: source.repository as string, commit: source.commit as string, tree: source.tree as string, manifestSHA256: source.manifestSHA256 as string, lockfileSHA256: source.lockfileSHA256 as string }
}
function isDigest(value: unknown): value is string { return typeof value === "string" && digest.test(value) }
function isCommitTree(commit: unknown, tree: unknown): commit is string {
  return typeof commit === "string" && typeof tree === "string" && oid.test(commit) && oid.test(tree) && commit.length === tree.length
}
function parseChecker(value: unknown): WorkspaceProjectSetupChecker {
  const checker = exactObject(value, ["imageID", "platform", "bunVersion"])
  if (typeof checker.imageID !== "string" || !/^sha256:[a-f0-9]{64}$/.test(checker.imageID) || checker.platform !== "linux/amd64" || checker.bunVersion !== "1.4.5") throw inputError()
  return { imageID: checker.imageID, platform: "linux/amd64", bunVersion: "1.4.5" }
}
function parseCache(value: unknown): WorkspaceProjectSetupCache {
  const cache = exactObject(value, ["sha256", "bytes"])
  if (typeof cache.sha256 !== "string" || !digest.test(cache.sha256) || !Number.isSafeInteger(cache.bytes) ||
    Number(cache.bytes) < 1 || Number(cache.bytes) > WORKSPACE_PROJECT_SETUP_LIMITS.cacheBytes) throw inputError()
  return { sha256: cache.sha256, bytes: Number(cache.bytes) }
}

function parseJSONC(text: string): Record<string, unknown> {
  try {
    const runtime = (globalThis as typeof globalThis & { Bun?: { JSONC: { parse(source: string): unknown } } }).Bun
    if (!runtime?.JSONC?.parse) throw inputError()
    return object(runtime.JSONC.parse(text))
  } catch { throw inputError() }
}
function bytes(text: string, max: number): Uint8Array {
  const encoded = new TextEncoder().encode(text)
  if (encoded.byteLength === 0 || encoded.byteLength > max || new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(encoded) !== text) throw inputError()
  return encoded
}
function sha256(data: Uint8Array): string { return createHash("sha256").update(data).digest("hex") }
function assertDigest(data: Uint8Array, expected: string): void { if (sha256(data) !== expected) throw inputError() }

function dependencyMap(value: unknown): Record<string, string> {
  if (value === undefined) return {}
  const map = object(value), result: Record<string, string> = {}
  for (const [name, spec] of Object.entries(map)) {
    if (!packageName.test(name) || typeof spec !== "string" || !spec.trim() || !validRange(spec) || /\s{2,}/.test(spec)) throw inputError()
    result[name] = spec
  }
  return result
}
function validateManifest(manifest: Record<string, unknown>, lockRoot: Record<string, unknown>): Record<string, string>[] {
  for (const key of ["workspaces", "overrides", "resolutions", "patchedDependencies", "patch", "catalog", "catalogs", "os", "cpu", "libc", "bundleDependencies", "bundledDependencies"]) {
    if (Object.hasOwn(manifest, key)) throw inputError()
  }
  const maps: Record<string, string>[] = []
  for (const field of dependencyFields) {
    const selected = dependencyMap(manifest[field]), locked = dependencyMap(lockRoot[field])
    if (!sameMap(selected, locked)) throw inputError()
    maps.push(selected)
  }
  return maps
}
function sameMap(left: Record<string, string>, right: Record<string, string>): boolean {
  const a = Object.keys(left).sort(), b = Object.keys(right).sort()
  return a.length === b.length && a.every((key, index) => key === b[index] && left[key] === right[key])
}
function checkIntegrity(value: unknown): string {
  if (typeof value !== "string" || !value.startsWith("sha512-")) throw inputError()
  const encoded = value.slice(7), data = Buffer.from(encoded, "base64")
  if (data.byteLength !== 64 || data.toString("base64") !== encoded) throw inputError()
  return value
}
function packagePlatform(metadata: Record<string, unknown>, field: "os" | "cpu" | "libc", target: string): boolean {
  const value = metadata[field]
  if (value === undefined) return true
  const entries = Array.isArray(value) ? value : [value]
  if (!entries.length || entries.some(item => typeof item !== "string" || !item)) throw inputError()
  const names = entries as string[]
  if (names.some(item => item === `!${target}`)) return false
  const positive = names.filter(item => !item.startsWith("!"))
  return positive.length === 0 || positive.includes(target)
}
function parsePackageRows(value: unknown, registry: string): ProjectPackageRow[] {
  const packages = object(value), entries = Object.entries(packages)
  if (!entries.length || entries.length > WORKSPACE_PROJECT_SETUP_LIMITS.packages) throw inputError()
  const rows = entries.map(([name, row]) => parsePackageRow(name, row, registry))
  validatePackageGraph(rows, new Set(entries.map(([name]) => name)))
  return rows
}
type ProjectPackageRow = { name: string; version: string; metadata: Record<string, unknown> }
function packageArchiveURL(registry: string, name: string, version: string): string {
  const leaf = name.slice(name.lastIndexOf("/") + 1)
  return `${registry}/${name}/-/${leaf}-${version}.tgz`
}
function parsePackageRow(name: string, value: unknown, registry: string): ProjectPackageRow {
  if (!packageName.test(name) || !isPackageTuple(value)) throw inputError()
  const separator = value[0].lastIndexOf("@"), resolvedName = value[0].slice(0, separator), version = value[0].slice(separator + 1)
  if (separator < 1 || resolvedName !== name || !exactVersion.test(version)) throw inputError()
  const tarball = value[1]
  if (tarball === "" ? registry !== "https://registry.npmjs.org" : tarball !== packageArchiveURL(registry, name, version)) throw inputError()
  const metadata = object(value[2])
  validatePackageMetadata(metadata)
  checkIntegrity(value[3])
  return { name, version, metadata }
}
type PackageTuple = [string, string, unknown, string]
function isPackageTuple(value: unknown): value is PackageTuple {
  return Array.isArray(value) && value.length === 4 && typeof value[0] === "string" && typeof value[1] === "string" && typeof value[3] === "string"
}
function validatePackageMetadata(metadata: Record<string, unknown>): void {
  const allowed = ["dependencies", "optionalDependencies", "peerDependencies", "optionalPeers", "os", "cpu", "libc", "bin", "hasInstallScript"]
  if (Object.keys(metadata).some(key => !allowed.includes(key))) throw inputError()
  for (const field of ["dependencies", "optionalDependencies", "peerDependencies"] as const) dependencyMap(metadata[field])
  if (metadata.optionalPeers !== undefined && (!Array.isArray(metadata.optionalPeers) || metadata.optionalPeers.some(item => typeof item !== "string" || !packageName.test(item)))) throw inputError()
  if (metadata.hasInstallScript !== undefined && typeof metadata.hasInstallScript !== "boolean") throw inputError()
  validateBin(metadata.bin)
}
function validatePackageGraph(rows: ProjectPackageRow[], names: Set<string>): void {
  for (const row of rows) validateRowDependencies(row, names)
}
function validateRowDependencies(row: ProjectPackageRow, names: Set<string>): void {
  const optionalPeers = new Set((row.metadata.optionalPeers as string[] | undefined) ?? [])
  for (const field of ["dependencies", "optionalDependencies", "peerDependencies"] as const) {
    const dependencies = dependencyMap(row.metadata[field])
    for (const [name, spec] of Object.entries(dependencies)) {
      if ((!names.has(name) && !(field === "peerDependencies" && optionalPeers.has(name))) || !validRange(spec)) throw inputError()
    }
  }
}
function validRange(spec: string): boolean { return spec === "*" || (range.test(spec) && /[0-9]/.test(spec)) }
function validateBin(value: unknown): void {
  if (value === undefined) return
  const entries = typeof value === "string" ? [["bin", value]] : Object.entries(object(value))
  if (!entries.length || entries.some(([command, path]) => !/^[a-z0-9][a-z0-9._-]*$/i.test(command) || typeof path !== "string" || !safeRelative(path))) throw inputError()
}
function safeRelative(value: string): boolean {
  const path = value.startsWith("./") ? value.slice(2) : value
  return Boolean(path) && !path.startsWith("/") && !path.includes("\\") && path.split("/").every(part => part && part !== "." && part !== "..")
}
function compatible(metadata: Record<string, unknown>): boolean {
  return packagePlatform(metadata, "os", "linux") && packagePlatform(metadata, "cpu", "x64") && packagePlatform(metadata, "libc", "glibc")
}

function checkedProjectRows(registry: string, manifestText: string, lockfileText: string): { rows: ProjectPackageRow[]; selected: Record<string, string>[] } {
  bytes(manifestText, WORKSPACE_PROJECT_SETUP_LIMITS.manifestBytes)
  bytes(lockfileText, WORKSPACE_PROJECT_SETUP_LIMITS.lockfileBytes)
  const manifest = parseJSONC(manifestText), lock = parseJSONC(lockfileText)
  const lockKeys = Object.keys(lock)
  if (lock.lockfileVersion !== 2 || lock.configVersion !== 1 ||
    lockKeys.some(key => !["lockfileVersion", "configVersion", "workspaces", "packages", "trustedDependencies"].includes(key)) ||
    (Object.hasOwn(lock, "trustedDependencies") && !isStringList(lock.trustedDependencies))) throw inputError()
  const workspaces = object(lock.workspaces)
  if (Object.keys(workspaces).length !== 1 || !Object.hasOwn(workspaces, "")) throw inputError()
  const lockRoot = object(workspaces[""])
  if (Object.keys(lockRoot).some(key => key !== "name" && key !== "trustedDependencies" && !dependencyFields.includes(key as DependencyField))) throw inputError()
  validateTrustedDependencies(manifest.trustedDependencies, lockRoot.trustedDependencies)
  return { selected: validateManifest(manifest, lockRoot), rows: parsePackageRows(lock.packages, registry) }
}
function isStringList(value: unknown): boolean { return Array.isArray(value) && value.every(item => typeof item === "string" && packageName.test(item)) }
function validateTrustedDependencies(manifest: unknown, locked: unknown): void {
  if (manifest !== undefined && !isStringList(manifest)) throw inputError()
  if (locked !== undefined && !isStringList(locked)) throw inputError()
  if (manifest !== undefined && locked !== undefined && JSON.stringify([...manifest as string[]].sort()) !== JSON.stringify([...locked as string[]].sort())) throw inputError()
}

function compatibleRows(rows: ProjectPackageRow[]): ProjectPackageRow[] {
  const selected = rows.filter(row => compatible(row.metadata))
  const names = new Set(selected.map(row => row.name))
  for (const row of selected) ensureCompatibleDependencies(row, names)
  return selected
}
function ensureCompatibleDependencies(row: ProjectPackageRow, names: Set<string>): void {
  const optionalPeers = new Set((row.metadata.optionalPeers as string[] | undefined) ?? [])
  for (const field of ["dependencies", "peerDependencies"] as const) {
    const dependencies = dependencyMap(row.metadata[field])
    for (const name of Object.keys(dependencies)) if (!names.has(name) && !(field === "peerDependencies" && optionalPeers.has(name))) throw inputError()
  }
}

/** Validate only the pinned root inputs and derive the portable Linux cache install set. */
export function workspaceProjectSetupInputs(profileValue: WorkspaceProjectSetupProfile, manifestText: string, lockfileText: string): WorkspaceProjectSetupInput {
  const profile = parseWorkspaceProjectSetupProfile(profileValue)
  const manifestBytes = bytes(manifestText, WORKSPACE_PROJECT_SETUP_LIMITS.manifestBytes)
  const lockfileBytes = bytes(lockfileText, WORKSPACE_PROJECT_SETUP_LIMITS.lockfileBytes)
  assertDigest(manifestBytes, profile.source.manifestSHA256); assertDigest(lockfileBytes, profile.source.lockfileSHA256)
  return projectSetupInputs(profile.registry, manifestText, lockfileText)
}

/** Validate pinned project inputs against a trusted registry without requiring image/cache profile fields. */
export function workspaceProjectSetupInputsForRegistry(registry: string, manifestText: string, lockfileText: string): WorkspaceProjectSetupInput {
  if (!safeRegistry(registry)) throw inputError()
  return projectSetupInputs(registry, manifestText, lockfileText)
}

function projectSetupInputs(registry: string, manifestText: string, lockfileText: string): WorkspaceProjectSetupInput {
  const checked = checkedProjectRows(registry, manifestText, lockfileText)
  const rows = compatibleRows(checked.rows), rowNames = new Set(rows.map(row => row.name))
  ensureSelectedPackages(checked.selected, rowNames)
  const packages = reachableProjectPackages(rows, checked.selected).map(({ name, version }) => ({ name, version }))
    .sort((left, right) => left.name.localeCompare(right.name) || left.version.localeCompare(right.version))
  if (!packages.length) throw inputError()
  return { packages }
}
function ensureSelectedPackages(selected: Record<string, string>[], rowNames: Set<string>): void {
  for (const index of [0, 1]) for (const name of Object.keys(selected[index] ?? {})) if (!rowNames.has(name)) throw inputError()
}

/** Platform-neutral children of incompatible package branches are not installed. */
function reachableProjectPackages(rows: ProjectPackageRow[], selected: Record<string, string>[]): ProjectPackageRow[] {
  const available = new Map(rows.map(row => [row.name, row]))
  const pending = selected.flatMap(dependencies => Object.keys(dependencies))
  const reached = new Map<string, ProjectPackageRow>()
  while (pending.length) {
    const row = available.get(pending.pop() ?? "")
    if (!row || reached.has(row.name)) continue
    reached.set(row.name, row)
    for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) {
      pending.push(...Object.keys(dependencyMap(row.metadata[field])))
    }
  }
  return [...reached.values()]
}
