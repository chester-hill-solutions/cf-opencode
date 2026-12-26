import { createHash } from "node:crypto"
import { chmodSync, lstatSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

export const caddyVersion = "2.8.4"
export type CaddyArch = "amd64" | "arm64"

export interface CaddyRelease {
  version: string
  arch: CaddyArch
  asset: string
  url: string
  sha256: string
  sha512: string
}

interface CaddyPin { sha256: string; sha512: string }

/** Official caddy_2.8.4_checksums.txt digests (SHA-512) and the SHA-256 of each downloaded tarball. */
const pins: Record<CaddyArch, CaddyPin> = {
  amd64: {
    sha256: "a7e8306c54138cf88e371c5ec0caf7baf142ecc1d60a30897dfb67d65d3748c8",
    sha512: "b8bec15d14fb033562af9f207850027bcbaa1f891edc9efe00d38bf39e1bf9944f8b6b8eba041ddd4c171cd70c905174c704d705be2f23bc678fe1eaf37a2485",
  },
  arm64: {
    sha256: "93a3eb31883d678c6590c6d823eb6bb9f7a3af66dcd9d53df3eb2c7528b2af05",
    sha512: "5466234be3e988071cef937aedbdd94c15b6f75cf7307397e67c2641219ac9bfe2c2bb3b31fc05bc68d3b6398bbe50abfa16ccf3b127318ccac31115ad26507c",
  },
}

export function caddyRelease(arch: CaddyArch): CaddyRelease {
  const pin = pins[arch]
  if (!pin) throw new Error("Unsupported Caddy architecture")
  const asset = "caddy_" + caddyVersion + "_linux_" + arch + ".tar.gz"
  return {
    version: caddyVersion,
    arch,
    asset,
    url: "https://github.com/caddyserver/caddy/releases/download/v" + caddyVersion + "/" + asset,
    sha256: pin.sha256,
    sha512: pin.sha512,
  }
}

export function hostCaddyArch(arch: string = process.arch): CaddyArch {
  if (arch === "x64") return "amd64"
  if (arch === "arm64") return "arm64"
  throw new Error("Unsupported Caddy host architecture")
}

export function digestBytes(algorithm: "sha256" | "sha512", bytes: Uint8Array) {
  return createHash(algorithm).update(bytes).digest("hex")
}

export function verifyDigests(bytes: Uint8Array, expected: { sha256: string; sha512: string }) {
  if (digestBytes("sha256", bytes) !== expected.sha256) throw new Error("Caddy release SHA-256 mismatch")
  if (digestBytes("sha512", bytes) !== expected.sha512) throw new Error("Caddy release SHA-512 mismatch")
  return expected
}

export function verifyCaddyBytes(bytes: Uint8Array, arch: CaddyArch) {
  return verifyDigests(bytes, caddyRelease(arch))
}

/** Only the exact first whitespace-delimited token is accepted; prefixes and suffixes are rejected. */
export function matchesCaddyVersion(output: string, version: string = caddyVersion) {
  return (output.trim().split(/\s+/)[0] ?? "") === "v" + version
}

export function assertCaddyVersionOutput(output: string, version: string = caddyVersion) {
  if (!matchesCaddyVersion(output, version)) throw new Error("Unexpected Caddy version")
}

/** Reject symlinks, directories, empty files and multiply-linked objects before execution. */
export function assertRegularExtractedCaddy(path: string) {
  let info
  try { info = lstatSync(path) }
  catch { throw new Error("Pinned Caddy archive did not extract caddy") }
  if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1 || info.size === 0) {
    throw new Error("Pinned Caddy archive did not extract a regular caddy binary")
  }
  return info
}

function versionOutput(path: string) {
  const result = Bun.spawnSync([path, "version"], { stdout: "pipe", stderr: "pipe" })
  if (result.exitCode !== 0) throw new Error("Pinned Caddy binary did not report its version")
  assertCaddyVersionOutput(result.stdout.toString())
}

async function download(release: CaddyRelease) {
  const response = await fetch(release.url, { redirect: "follow", signal: AbortSignal.timeout(120_000) })
  if (!response.ok) throw new Error("Caddy release download failed (" + response.status + ")")
  return new Uint8Array(await response.arrayBuffer())
}

function unpack(archive: string, stage: string, destination: string) {
  const extracted = mkdtempSync(join(stage, "unpack-"))
  try {
    const result = Bun.spawnSync(["tar", "--no-same-owner", "-xzf", archive, "-C", extracted, "caddy"], {
      stdout: "pipe", stderr: "pipe",
    })
    if (result.exitCode !== 0) throw new Error("Pinned Caddy archive could not be extracted")
    const binary = join(extracted, "caddy")
    assertRegularExtractedCaddy(binary)
    const checked = Bun.spawnSync([binary, "version"], { stdout: "pipe", stderr: "pipe" })
    if (checked.exitCode !== 0 || !matchesCaddyVersion(checked.stdout.toString())) {
      throw new Error("Pinned Caddy archive contains an unexpected binary")
    }
    renameSync(binary, destination)
    chmodSync(destination, 0o755)
    versionOutput(destination)
  } finally {
    rmSync(extracted, { recursive: true, force: true })
  }
}

async function install(directory: string) {
  if (process.platform !== "linux") throw new Error("Download the pinned Linux Caddy binary on Linux")
  const release = caddyRelease(hostCaddyArch())
  const bytes = await download(release)
  const verified = verifyDigests(bytes, release)
  const archive = join(directory, release.asset)
  const destination = join(directory, "caddy")
  try {
    writeFileSync(archive, bytes, { mode: 0o600 })
    unpack(archive, directory, destination)
  } finally {
    rmSync(archive, { force: true })
  }
  return { version: release.version, arch: release.arch, asset: release.asset, sha256: verified.sha256, sha512: verified.sha512 }
}

const [, , directory, extra] = process.argv
if (import.meta.main) {
  if (!directory || extra !== undefined) throw new Error("Usage: caddy-release.ts OUTPUT_DIRECTORY")
  const result = await install(resolve(directory))
  console.log(JSON.stringify({ caddy: result }))
}
