import { spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { auditBundle, auditHostPackages, auditNative } from "./licenses"

export interface Target {
  platform: string
  arch: string
}
const host: Target = { platform: process.platform, arch: process.arch }

function directory(parent: string, name: string) {
  const path = join(parent, name)
  mkdirSync(path, { mode: 0o700 })
  return path
}

function compatible(binary: Buffer, target: Target) {
  const machine = target.arch === "x64" ? 62 : 183
  return target.platform === "linux" && ["x64", "arm64"].includes(target.arch) &&
    binary.length >= 64 && binary.readUInt32BE(0) === 0x7f454c46 &&
    binary[4] === 2 && binary[5] === 1 && binary.readUInt16LE(18) === machine
}

// The parent keeps its own digests. The disposable stage never supplies trusted metadata.
export function fingerprint(path: string, target = host) {
  if (!existsSync(path) || !lstatSync(path).isFile()) throw Error("Missing staged executable. Rebuild the offline fixture.")
  const binary = readFileSync(path)
  if (!compatible(binary, target)) {
    throw Error("Target mismatch. Rebuild on a Linux x64 or arm64 runner matching the executable.")
  }
  return createHash("sha256").update(binary).digest("hex")
}

export function verifyExecutable(path: string, expected: string, target = host) {
  if (fingerprint(path, target) !== expected) throw Error("Staged digest mismatch. Discard the fixture and rebuild.")
}

// No child stderr or command line is copied into CI logs.
export function execute(step: string, program: string, args: string[], options: {
  cwd?: string; env?: Record<string, string>; timeout?: number; expectedExit?: 0 | 1
} = {}) {
  const { expectedExit = 0, ...spawnOptions } = options
  const result = spawnSync(program, args, {
    env: { PATH: "/usr/bin:/bin" }, timeout: 30_000, ...spawnOptions,
    stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", killSignal: "SIGKILL",
  })
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
    throw Error(step + " timed out. Inspect runner load and storage availability.")
  }
  if (step === "inspect" && result.stderr) {
    throw Error("Unexpected stderr during installed inspection.")
  }
  if (result.status === 125) throw Error(step + " could not enforce socket denial. Use a Linux runner with seccomp.")
  if (result.status !== expectedExit) {
    if (step === "write" || step === "reopen") {
      throw Error(step + " failed. Check the staged executable, available storage capacity and directory permissions.")
    }
    throw Error(step + " failed. Check Linux build tools and staged dependencies.")
  }
  return result.stdout.trim()
}

function stage(root: string) {
  const app = join(root, "store")
  const guard = join(root, "deny")
  const meta = join(root, "inputs.json")
  execute("Bun compile", process.execPath, ["--no-env-file", "--no-install", "build", "--compile",
    "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig",
    "--compile-executable-path", process.execPath, "--metafile=" + meta, "--outfile=" + app,
    "scripts/portability/offline-child.ts"])
  execute("Network guard compile", "cc", ["-Wall", "-Werror", "-o", guard, "scripts/portability/offline-network.c"])
  auditBundle(meta)
  for (const binary of [app, guard]) {
    auditNative(execute("Native asset inspection", "readelf", ["-d", binary]), binary === app ? "Bun" : "guard")
  }
  return { app, guard, appDigest: fingerprint(app), guardDigest: fingerprint(guard) }
}

function smoke(root: string) {
  const { app, guard, appDigest, guardDigest } = stage(root)
  const state = directory(root, "state")
  const nonce = randomUUID()
  console.log("[stage] " + process.platform + "/" + process.arch + " Bun " + Bun.version +
    " storage sha256=" + appDigest + " network guard sha256=" + guardDigest)
  for (const phase of ["write", "reopen"]) {
    const child = directory(root, phase)
    const env = {
      HOME: directory(child, "home"), XDG_CACHE_HOME: directory(child, "cache"),
      BUN_INSTALL_CACHE_DIR: directory(child, "packages"), TMPDIR: directory(child, "tmp"),
    }
    verifyExecutable(guard, guardDigest)
    verifyExecutable(app, appDigest)
    const result = execute(phase, guard, [app, phase, state, nonce], { cwd: directory(child, "cwd"), env })
    verifyEvidence(result, nonce)
    console.log("[" + phase + "] fresh process, socket denial verified, matching receipt and wake")
  }
}

export function verifyEvidence(result: string, nonce: string) {
  if (result !== JSON.stringify([nonce, nonce])) throw Error("Receipt and wake mismatch. Inspect transaction recovery.")
}

if (import.meta.main) {
  let root: string | undefined
  try {
    auditHostPackages()
    root = mkdtempSync("/tmp/aboiteau-offline-")
    smoke(root)
  } catch (error) {
    const reason = error instanceof Error && !("code" in error) ? error.message : "Check temporary storage and frozen inputs."
    console.error("[offline] " + reason)
    process.exitCode = 1
  } finally {
    if (root) rmSync(root, { recursive: true, force: true })
  }
}
