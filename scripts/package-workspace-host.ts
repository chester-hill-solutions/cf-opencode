import { createHash } from "node:crypto"
import { chmod, lstat, mkdtemp, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { inlineWasmAssets } from "./lib/inline-wasm"

function fields(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Stow lockfile")
  return value as Record<string, unknown>
}

function releasePin(lock: unknown, name: string) {
  const entry = fields(fields(lock).packages)[name]
  if (!Array.isArray(entry)) throw new Error("Missing locked Stow package")
  const [release, , , integrity] = entry
  if (typeof release !== "string" || !release.startsWith(name + "@") ||
    typeof integrity !== "string" || !integrity.startsWith("sha512-")) throw new Error("Invalid Stow release pin")
  return { release, integrity }
}

async function lockedStowBinary(root: string, platform: string, archive: string) {
  if (!/^linux-(arm64|x64)$/.test(platform)) throw new Error("Expected linux-arm64 or linux-x64")
  const name = "@chester-hill-solutions/stow-s3-" + platform
  const lock = Bun.JSONC.parse(await Bun.file(join(root, "bench/hybrid/storage/bun.lock")).text())
  const { release, integrity } = releasePin(lock, name)
  const bytes = new Uint8Array(await Bun.file(archive).arrayBuffer())
  if ("sha512-" + createHash("sha512").update(bytes).digest("base64") !== integrity) {
    throw new Error("Stow archive differs from the locked release")
  }
  const files = await new Bun.Archive(Bun.gunzipSync(bytes)).files("package/bin/stow-s3")
  const binary = files.get("package/bin/stow-s3")
  if (!binary?.size) throw new Error("Stow release is missing its executable")
  return { binary, release, integrity }
}

/** Assemble the standalone workspace service from the same pinned Stow release used in qualification. */
export async function packageWorkspaceHost(platform: string, archive: string, destination: string) {
  const root = resolve(import.meta.dir, "..")
  const { binary, release, integrity } = await lockedStowBinary(root, platform, archive)
  const bundle = await Bun.build({ target: "bun", entrypoints: [join(root, "scripts/serve-workspace-import.ts")] })
  if (!bundle.success) throw new AggregateError(bundle.logs, "Could not bundle the workspace host")
  const { source: hostSource } = await inlineWasmAssets(bundle.outputs)
  const host = new Blob([hostSource])
  const output = resolve(destination)
  if (await lstat(output).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return false
    throw error
  })) throw new Error("Package destination already exists")
  const staging = await mkdtemp(join(dirname(output), ".workspace-host-"))
  try {
    const artifacts = { "import-host.js": host, "stow-s3": binary }
    const hashes: Record<string, { sha256: string }> = {}
    for (const [filename, blob] of Object.entries(artifacts)) {
      const content = new Uint8Array(await blob.arrayBuffer())
      await writeFile(join(staging, filename), content, { mode: filename === "stow-s3" ? 0o555 : 0o444 })
      hashes[filename] = { sha256: createHash("sha256").update(content).digest("hex") }
    }
    const manifest = { schemaVersion: 1, component: "workspace-host", platform, stow: { release, integrity }, files: hashes }
    await writeFile(join(staging, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", { mode: 0o444 })
    await chmod(staging, 0o755)
    await rename(staging, output)
    return manifest
  } finally { await rm(staging, { recursive: true, force: true }) }
}

if (import.meta.main) {
  const [platform, archive, destination, extra] = process.argv.slice(2)
  if (!platform || !archive || !destination || extra !== undefined) throw new Error("Usage: package-workspace-host.ts PLATFORM STOW_RELEASE_TGZ NEW_DIRECTORY")
  process.stdout.write(JSON.stringify(await packageWorkspaceHost(platform, archive, destination)) + "\n")
}
