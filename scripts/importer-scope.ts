import { createHash } from "node:crypto"
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync } from "node:fs"
import { isIP } from "node:net"
import { isAbsolute, join, resolve } from "node:path"
import { parseWorkspaceRepositoryBinding } from "../src/workspace-repository"
import { parseWorkspaceReadiness } from "../stow-workspace"

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid importer configuration")
  return value as Record<string, unknown>
}

function identifier(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)) throw new Error("Invalid importer scope ID")
  return value
}

/** Operator files sit outside the Git checkout. Never follow links to read private credentials. */
export function privateText(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || stat.size > 16 * 1024) {
      throw new Error("Importer configuration must be a bounded, owner-only regular file")
    }
    return readFileSync(fd, "utf8").trim()
  } finally { closeSync(fd) }
}

export function ownedDirectory(path: string, forbiddenMode: number) {
  const stat = lstatSync(path)
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & forbiddenMode)) {
    throw new Error("Unsafe importer directory ownership or permissions")
  }
}

function scope(value: unknown, bucketName: (value: unknown) => string) {
  const config = record(value)
  if (config.schemaVersion !== 1) throw new Error("Unsupported importer configuration")
  return {
    tenantID: identifier(config.tenantID), conversationID: identifier(config.conversationID),
    bucket: bucketName(config.bucket), workspaceID: identifier(config.workspaceID),
    binding: parseWorkspaceRepositoryBinding(config.binding),
  }
}

export function parseImportScope(value: unknown) { return scope(value, identifier) }

function portableBucket(value: unknown): string {
  // Managed scopes use the DNS-compatible S3 subset; native Stow accepts more.
  const reservedPrefixes = ["xn--", "sthree-", "amzn-s3-demo-"]
  if (typeof value !== "string" || value.length < 3 || value.length > 63 ||
    !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])$/.test(value) || value.includes("..") ||
    value.includes(".-") || value.includes("-.") || isIP(value) !== 0 ||
    reservedPrefixes.some(prefix => value.startsWith(prefix))) {
    throw new Error("Invalid portable Stow bucket name")
  }
  return value
}

export function parseManagedStowConfig(value: unknown) {
  const config = record(value)
  if (config.schemaVersion !== 1 || !isAbsoluteString(config.binaryPath) ||
    typeof config.binarySHA256 !== "string" || !/^[a-f0-9]{64}$/.test(config.binarySHA256)) {
    throw new Error("Invalid managed Stow configuration")
  }
  return { binaryPath: config.binaryPath, binarySHA256: config.binarySHA256 }
}

function isAbsoluteString(value: unknown): value is string {
  return typeof value === "string" && isAbsolute(value) && resolve(value) === value
}

function safeManagedBinaryStat(path: string) {
  const before = lstatSync(path)
  if (!before || !before.isFile() || before.uid !== 0 && before.uid !== process.getuid?.() ||
    (before.mode & 0o022) !== 0 || (before.mode & 0o111) === 0) {
    throw new Error("Managed Stow binary must be a safe root- or user-owned executable regular file")
  }
  return before
}

function fileSHA256(fd: number) {
  const hash = createHash("sha256"), chunk = Buffer.allocUnsafe(64 * 1024)
  let count = readSync(fd, chunk, 0, chunk.length, null)
  while (count) {
    hash.update(chunk.subarray(0, count))
    count = readSync(fd, chunk, 0, chunk.length, null)
  }
  return hash.digest("hex")
}

function verifyOpenedManagedBinary(fd: number, before: NonNullable<ReturnType<typeof lstatSync>>, expectedHash: string) {
  const opened = fstatSync(fd)
  if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size) {
    throw new Error("Managed Stow binary changed while being verified")
  }
  const digest = fileSHA256(fd), after = fstatSync(fd)
  if (after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || digest !== expectedHash) {
    throw new Error("Managed Stow binary does not match its pinned SHA-256")
  }
}

/** Verify the exact operator-pinned binary without following its final path component. */
export function verifyManagedStowBinary(config: { binaryPath: string; binarySHA256: string }): void {
  const parsed = parseManagedStowConfig({ schemaVersion: 1, ...config })
  const before = safeManagedBinaryStat(parsed.binaryPath)
  const fd = openSync(parsed.binaryPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try { verifyOpenedManagedBinary(fd, before, parsed.binarySHA256) }
  finally { closeSync(fd) }
}

export function parseManagedImportScope(value: unknown) {
  return scope(value, portableBucket)
}

export function stowReadiness(root: string, scope: ReturnType<typeof parseImportScope>, value: unknown) {
  const ready = record(value)
  const capabilities = record(ready.capabilities)
  if (ready.protocolVersion !== 1 || ready.mode !== "local" || ready.backend !== "filesystem" ||
    capabilities.persistent !== true || capabilities.conditionalWrites !== true) throw new Error("Unsupported Stow service")
  const workspace = join(root, "checkout")
  const identity = { version: 1 as const, workspace_id: scope.workspaceID, bucket: scope.bucket, root: workspace,
    working_directory: workspace, registry_dir: join(root, "state") }
  return parseWorkspaceReadiness({ ...identity, endpoint: ready.endpoint, region: ready.region,
    access_key_id: ready.accessKeyId, secret_access_key: ready.secretAccessKey }, identity)
}

export function privateJSON(path: string): unknown {
  const value = privateText(path)
  try { return JSON.parse(value) }
  catch { throw new Error("Invalid importer JSON file") }
}
