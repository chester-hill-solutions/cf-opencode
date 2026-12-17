import { lstat, realpath } from "node:fs/promises"
import { join, resolve } from "node:path"
import { redactionFindings } from "../g1-qualification/receipt"
import type { BundleManifest } from "./manifest"
import { compatible, dataVersion, pointer, privateDirectory, verifiedRelease } from "./release"

// Manifest labels are syntactically bounded but may still contain credentials.
// Only the offline profile's public vocabulary may cross into diagnostics.
const supported = ["health", "local-traces", "maintenance", "synthetic-limit"]
const disabled = ["accounts", "browser", "cloudflared", "email", "executor", "opencode", "pglite",
  "pgvector", "providers", "signup", "stow", "telemetry-export", "tenants"]

export const offlineCapabilities = { enabled: supported, disabled }

function declarations({ capabilities, dependencies }: BundleManifest) {
  // The offline build declares no outbound services. Do not silently drop a new one.
  if (dependencies.length || !capabilities.enabled.every(name => supported.includes(name)) ||
    !capabilities.disabled.every(name => disabled.includes(name))) return undefined
  return { capabilities, dependencies }
}

async function validRoot(root: string) {
  if (resolve(root) !== root) return false
  await privateDirectory(root)
  const actual = await realpath(root)
  return actual === root || (process.platform === "darwin" && actual === "/private" + root)
}

async function metadata(path: string) {
  try { return await lstat(path) }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined
    throw error
  }
}

// Never open SQLite or enumerate the state directory.
async function privateDatabase(root: string) {
  const file = join(root, "state", "workspace-tools.sqlite")
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    const entry = await metadata(file + suffix)
    if (!entry && suffix) continue
    if (!entry?.isFile() || entry.nlink !== 1 || entry.uid !== process.getuid?.() ||
      (entry.mode & 0o7777) !== 0o600) return false
  }
  return true
}

function failure(action: string) {
  return { ok: false, errors: [action], capabilities: { enabled: [] as string[], disabled: [] as string[] },
    dependencies: [] as string[] }
}

/** Read-only snapshot of release integrity and shared state metadata, not a service health probe. */
export async function inspectInstall(root: string) {
  let action = "Use an absolute installation root owned by the service user with mode 0700."
  try {
    if (!await validRoot(root)) return failure(action)
    action = "Check whether a release writer is active or interrupted before retrying."
    if (await metadata(join(root, ".release-lock"))) return failure(action)
    action = "Restore current as an owned relative link to releases/<version>."
    const version = await pointer(root, "current")
    if (!version) return failure(action)
    action = "Restore releases and its selected directory as owned directories with mode 0700."
    const releases = join(root, "releases")
    await privateDirectory(releases)
    const selected = join(releases, version)
    action = "Restore the selected release from a verified bundle matching this architecture and version."
    const manifest = await verifiedRelease(selected, version)
    action = "Review unknown capability or outbound dependency labels in the release manifest."
    const profile = declarations(manifest)
    if (!profile || redactionFindings(profile).length) return failure(action)
    action = "Check state ownership, directory mode 0700 and the private data-version marker."
    const data = await dataVersion(root, true)
    action = "Select a release compatible with the existing data version."
    compatible(manifest, data)
    action = "Verify the shared SQLite database exists and all database files are owned, regular, without aliases and mode 0600."
    if (!await privateDatabase(root)) return failure(action)
    action = "Release changed during inspection. Retry after activation completes."
    if (await pointer(root, "current") !== version || await metadata(join(root, ".release-lock"))) return failure(action)
    return { ok: true, errors: [] as string[], database: "private", ...profile }
  } catch {
    // Parser exceptions, system errors and paths can contain private data.
    return failure(action)
  }
}
