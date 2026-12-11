import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { lstat, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { WORKSPACE_OFFLINE_SETUP_BUN_VERSION } from "../src/workspace-offline-setup"
import { WORKSPACE_PROJECT_SETUP_LIMITS, workspaceProjectSetupInputsForRegistry, type WorkspaceProjectSetupInput } from "../src/workspace-project-setup"
import { readProjectSetupGitInputs } from "./workspace-project-setup-source"
import { firstUnverifiedProjectSetupPackage } from "../runtime/project-setup/bootstrap"

export const RATCHET_SETUP_SOURCE = {
  repository: "https://github.com/chester-hill-solutions/ratchet-strap",
  commit: "8ba656a6aa6f951838437f57bacb4fea80a3c9a3",
  tree: "74fd3962c4efbc8a117cfeeb4fd5be0bb1a23c69",
  manifestSHA256: "ac79d3f3c5225b38f7e44c93bc28faf8f271f877980735d8c6f67ae1b53265a2",
  lockfileSHA256: "ecbf094efe6bd075526583454e58b6abdeb200b28e78505b74a5143671fd3b0f",
} as const
export const RATCHET_SETUP_REGISTRY = "https://registry.npmjs.org"
export const RATCHET_SETUP_EXPECTED_PACKAGE_COUNT = 44
const SETUP_TIMEOUT_MS = 90_000
const FAILURE = "Ratchet project cache could not be prepared from the pinned source."

type CacheFailureStage = "preflight" | "warm_install" | "warm_package_verification" | "pack" | "archive_size" | "readback"

export class RatchetCachePreparationError extends Error {
  constructor(readonly stage: CacheFailureStage, readonly packageName?: string) { super(FAILURE) }
}

export interface PreparedRatchetProjectCache {
  artifact: string
  cache: { bytes: number; sha256: string }
  packages: WorkspaceProjectSetupInput["packages"]
}

async function command(args: string[], cwd: string, env: Record<string, string>, stage: "warm_install" | "pack"): Promise<void> {
  const child = Bun.spawn(args, { cwd, env, stdin: "ignore", stdout: "ignore", stderr: "ignore" })
  const timer = setTimeout(() => child.kill("SIGKILL"), SETUP_TIMEOUT_MS)
  try {
    if (await child.exited !== 0) throw new RatchetCachePreparationError(stage)
  } finally { clearTimeout(timer) }
}

function sanitizedEnvironment(root: string, home: string, cache: string, temporary: string): Record<string, string> {
  return { PATH: "/usr/bin:/bin", HOME: home, TMPDIR: temporary, BUN_INSTALL_CACHE_DIR: cache,
    BUN_CONFIG_NO_CLEAR_TERMINAL: "1", NO_COLOR: "1", LANG: "C", LC_ALL: "C", PWD: root }
}

async function verifySource(source: string): Promise<{ manifest: Uint8Array; lockfile: Uint8Array }> {
  const inputs = await readProjectSetupGitInputs(source, RATCHET_SETUP_SOURCE)
  const manifestBytes = new TextEncoder().encode(inputs.manifest), lockBytes = new TextEncoder().encode(inputs.lockfile)
  if (createHash("sha256").update(manifestBytes).digest("hex") !== RATCHET_SETUP_SOURCE.manifestSHA256 ||
    createHash("sha256").update(lockBytes).digest("hex") !== RATCHET_SETUP_SOURCE.lockfileSHA256) throw new Error(FAILURE)
  return { manifest: manifestBytes, lockfile: lockBytes }
}

async function digestFile(path: string): Promise<{ bytes: number; sha256: string }> {
  const info = await lstat(path)
  if (!info.isFile() || info.size < 1) throw new RatchetCachePreparationError("pack")
  if (info.size > WORKSPACE_PROJECT_SETUP_LIMITS.cacheBytes) throw new RatchetCachePreparationError("archive_size")
  const hash = createHash("sha256")
  let bytes = 0
  for await (const chunk of createReadStream(path)) {
    const value = chunk as Buffer
    bytes += value.byteLength
    if (bytes > WORKSPACE_PROJECT_SETUP_LIMITS.cacheBytes) throw new RatchetCachePreparationError("archive_size")
    hash.update(value)
  }
  if (bytes !== info.size) throw new RatchetCachePreparationError("pack")
  return { bytes, sha256: hash.digest("hex") }
}

/** Warm the pinned dependency cache in disposable, isolated directories; caller owns directory cleanup. */
export async function prepareRatchetProjectCache(source: string, directory: string): Promise<PreparedRatchetProjectCache> {
  if (process.platform !== "linux" || process.arch !== "x64" || Bun.version !== WORKSPACE_OFFLINE_SETUP_BUN_VERSION) throw new RatchetCachePreparationError("preflight")
  const inputs = await verifySource(source)
  const manifest = new TextDecoder("utf-8", { fatal: true }).decode(inputs.manifest)
  const lockfile = new TextDecoder("utf-8", { fatal: true }).decode(inputs.lockfile)
  const plan = workspaceProjectSetupInputsForRegistry(RATCHET_SETUP_REGISTRY, manifest, lockfile)
  if (plan.packages.length !== RATCHET_SETUP_EXPECTED_PACKAGE_COUNT) throw new RatchetCachePreparationError("preflight")
  return warmRatchetCache(source, directory, inputs, plan)
}

async function warmRatchetCache(source: string, directory: string, inputs: { manifest: Uint8Array; lockfile: Uint8Array }, plan: WorkspaceProjectSetupInput): Promise<PreparedRatchetProjectCache> {
  const target = resolve(directory)
  await mkdir(target, { recursive: true, mode: 0o700 })
  const artifact = join(target, "ratchet-bun-cache.pack")
  try { await stat(artifact); throw new Error(FAILURE) } catch (error) { if (!(error instanceof Error) || !("code" in error && error.code === "ENOENT")) throw error }
  const isolated = await mkdtemp(join(target, ".ratchet-setup-"))
  const project = join(isolated, "project"), home = join(isolated, "home"), cache = join(isolated, "cache"), temporary = join(isolated, "tmp")
  await Promise.all([mkdir(project, { mode: 0o700 }), mkdir(home, { mode: 0o700 }), mkdir(cache, { mode: 0o700 }), mkdir(temporary, { mode: 0o700 })])
  try {
    await Promise.all([writeFile(join(project, "package.json"), inputs.manifest, { mode: 0o600 }),
      writeFile(join(project, "bun.lock"), inputs.lockfile, { mode: 0o600 }),
      writeFile(join(project, "bunfig.toml"), `[install]\nregistry = ${JSON.stringify(RATCHET_SETUP_REGISTRY)}\n`, { mode: 0o600 })])
    const env = sanitizedEnvironment(project, home, cache, temporary)
    await assertInputsStable(source, project, inputs)
    await command([process.execPath, "install", "--frozen-lockfile", "--ignore-scripts", "--no-env-file"], project, env, "warm_install")
    const unverifiedPackage = await firstUnverifiedProjectSetupPackage(project, plan.packages)
    if (unverifiedPackage) {
      const knownPackage = plan.packages.some(pkg => pkg.name === unverifiedPackage)
      if (!knownPackage) throw new RatchetCachePreparationError("warm_package_verification")
      throw new RatchetCachePreparationError("warm_package_verification", unverifiedPackage)
    }
    await command([process.execPath, "--no-env-file", "pm", "cache", "pack", artifact], project, env, "pack")
    await assertInputsStable(source, project, inputs)
    return { artifact, cache: await digestFile(artifact), packages: plan.packages }
  } catch (error) {
    await rm(artifact, { force: true })
    throw error
  } finally { await rm(isolated, { recursive: true, force: true }) }
}

async function assertInputsStable(source: string, project: string, inputs: { manifest: Uint8Array; lockfile: Uint8Array }): Promise<void> {
  const observed = await verifySource(source)
  if (!Buffer.from(observed.manifest).equals(Buffer.from(inputs.manifest)) || !Buffer.from(observed.lockfile).equals(Buffer.from(inputs.lockfile))) {
    throw new RatchetCachePreparationError("readback")
  }
  await assertStagedInputs(project, inputs)
}

async function assertStagedInputs(project: string, inputs: { manifest: Uint8Array; lockfile: Uint8Array }): Promise<void> {
  const [manifest, lockfile] = await Promise.all([readFile(join(project, "package.json")), readFile(join(project, "bun.lock"))])
  if (!manifest.equals(Buffer.from(inputs.manifest)) || !lockfile.equals(Buffer.from(inputs.lockfile))) throw new RatchetCachePreparationError("readback")
}
