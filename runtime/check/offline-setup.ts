import { lstat, mkdir, readFile, stat, writeFile } from "node:fs/promises"
import { createHash } from "node:crypto"
import { join } from "node:path"
import {
  WORKSPACE_OFFLINE_SETUP_ARTIFACT_BYTES,
  WORKSPACE_OFFLINE_SETUP_ARTIFACT_SHA256,
  WORKSPACE_OFFLINE_SETUP_BUN_VERSION,
  workspaceOfflineSetupInputs,
} from "../../src/workspace-offline-setup"
import type { VerifiedWorkspaceCheckSnapshot } from "../../src/workspace-check-snapshot"

const FIXTURE_TARBALL = "/opt/aboiteau-check/setup-fixture/setup-fixture-1.0.0.tgz"
const FIXTURE_CONTENT = 'export const setupFixture = Object.freeze({ profile: "bun-offline-fixture-v1", value: "fixture dependency resolved" })\n'
const BUN = "/usr/local/bin/bun"
const CONFIG = "/opt/aboiteau-check/bunfig.toml"
export interface OfflineSetupOptions {
  bunExecutable?: string
  configPath?: string
  fixtureTarball?: string
  expectedBunVersion?: string
}

async function stageSetup(
  snapshot: Pick<VerifiedWorkspaceCheckSnapshot, "files" | "symlinks">,
  workspace: string,
  options: OfflineSetupOptions = {},
): Promise<{ root: string; home: string; cache: string; temporary: string; manifestSHA256: string; lockfileSHA256: string } | undefined> {
  const { manifest, lockfile, manifestSHA256, lockfileSHA256 } = await workspaceOfflineSetupInputs(snapshot)
  const root = join(workspace, "setup")
  const fixtureDirectory = join(root, ".aboiteau-setup")
  const home = join(workspace, "setup-home")
  const cache = join(workspace, "setup-cache")
  const temporary = join(workspace, "setup-tmp")
  await Promise.all([mkdir(root, { recursive: false, mode: 0o700 }), mkdir(home, { recursive: false, mode: 0o700 }),
    mkdir(cache, { recursive: false, mode: 0o700 }), mkdir(temporary, { recursive: false, mode: 0o700 })])
  await mkdir(fixtureDirectory, { recursive: false, mode: 0o700 })
  await writeFile(join(root, "package.json"), manifest, { flag: "wx", mode: 0o600 })
  await writeFile(join(root, "bun.lock"), lockfile, { flag: "wx", mode: 0o600 })
  const fixtureTarball = options.fixtureTarball ?? FIXTURE_TARBALL
  const fixtureStat = await stat(fixtureTarball)
  if (!fixtureStat.isFile() || fixtureStat.size !== WORKSPACE_OFFLINE_SETUP_ARTIFACT_BYTES) return undefined
  const fixtureBytes = await readFile(fixtureTarball)
  if (createHash("sha256").update(fixtureBytes).digest("hex") !== WORKSPACE_OFFLINE_SETUP_ARTIFACT_SHA256) return undefined
  await writeFile(join(fixtureDirectory, "setup-fixture-1.0.0.tgz"), fixtureBytes, { flag: "wx", mode: 0o600 })
  return { root, home, cache, temporary, manifestSHA256, lockfileSHA256 }
}

async function runInstaller(paths: { root: string; home: string; cache: string; temporary: string }, options: OfflineSetupOptions): Promise<number> {
  const result = Bun.spawn([options.bunExecutable ?? BUN, "install", "--offline", "--frozen-lockfile", "--ignore-scripts", "--no-env-file",
    `--cache-dir=${paths.cache}`, `--config=${options.configPath ?? CONFIG}`], {
    cwd: paths.root,
    env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: paths.home, TMPDIR: paths.temporary, BUN_OPTIONS: "", BUN_INSTALL_CACHE_DIR: paths.cache },
    stdin: "ignore", stdout: "ignore", stderr: "ignore",
  })
  return result.exited
}

async function verifiedInputs(root: string, manifestSHA256: string, lockfileSHA256: string): Promise<boolean> {
  const [manifest, lockfile] = await Promise.all([readFile(join(root, "package.json")), readFile(join(root, "bun.lock"))])
  return createHash("sha256").update(manifest).digest("hex") === manifestSHA256 &&
    createHash("sha256").update(lockfile).digest("hex") === lockfileSHA256
}

async function verifiedPackage(packageDirectory: string): Promise<boolean> {
  const packageStat = await lstat(packageDirectory)
  const packageInfo = await lstat(join(packageDirectory, "package.json"))
  const artifact = await lstat(join(packageDirectory, "index.js"))
  if (!packageStat.isDirectory() || packageStat.isSymbolicLink() || !isRegularFile(packageInfo) || !isRegularFile(artifact) || artifact.size === 0) return false
  const metadata = JSON.parse(await readFile(join(packageDirectory, "package.json"), "utf8")) as Record<string, unknown>
  if (metadata.name !== "@aboiteau/setup-fixture" || metadata.version !== "1.0.0" ||
    await readFile(join(packageDirectory, "index.js"), "utf8") !== FIXTURE_CONTENT) return false
  return true
}

function isRegularFile(value: Awaited<ReturnType<typeof lstat>>): boolean {
  return value.isFile() && !value.isSymbolicLink()
}

async function verifiedArtifact(root: string, manifestSHA256: string, lockfileSHA256: string): Promise<boolean> {
  if (!await verifiedInputs(root, manifestSHA256, lockfileSHA256)) return false
  return verifiedPackage(join(root, "node_modules", "@aboiteau", "setup-fixture"))
}

/** Stage only validated setup inputs, require the image's exact Bun, and verify install output. */
export async function installOfflineFixture(
  snapshot: Pick<VerifiedWorkspaceCheckSnapshot, "files" | "symlinks">,
  workspace: string,
  options: OfflineSetupOptions = {},
): Promise<boolean> {
  if (Bun.version !== (options.expectedBunVersion ?? WORKSPACE_OFFLINE_SETUP_BUN_VERSION)) return false
  const paths = await stageSetup(snapshot, workspace, options)
  if (!paths || await runInstaller(paths, options) !== 0) return false
  return verifiedArtifact(paths.root, paths.manifestSHA256, paths.lockfileSHA256)
}
