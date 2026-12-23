/**
 * Build the Blood backend (blood/backend) to WebAssembly.
 *
 * Run with `bun run build:blood`. The output is committed as
 * blood/backend/aboiteau_backend.wasm so typecheck, tests and deploys work
 * without the Blood toolchain installed. See docs/blood-backend.md.
 */
import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { resolve } from "node:path"
import { readFile } from "node:fs/promises"

const root = resolve(import.meta.dir, "..")
const project = resolve(root, "blood/backend")
const wasmPath = resolve(project, "aboiteau_backend.wasm")

function findBlood(): string {
  const candidates = [
    process.env.BLOOD_BIN,
    Bun.which("blood"),
    resolve(homedir(), ".blood/bin/blood"),
  ].filter((value): value is string => Boolean(value))
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error("No blood compiler found. Install it from https://github.com/anomalyco/blood or set BLOOD_BIN.")
}

async function main(): Promise<void> {
  const blood = findBlood()
  const result = spawnSync(blood, [
    "build", "aboiteau.backend.main",
    "--target", "wasm32-unknown-unknown",
    "--emit", "cdylib",
    "-o", wasmPath,
  ], { cwd: project, encoding: "utf8" })
  if (result.status !== 0) {
    process.stderr.write(result.stdout ?? "")
    process.stderr.write(result.stderr ?? "")
    throw new Error(`blood build failed with status ${result.status}`)
  }
  const wasm = await readFile(wasmPath)
  const sha256 = createHash("sha256").update(wasm).digest("hex")
  process.stdout.write(`built ${wasm.byteLength} bytes -> blood/backend/aboiteau_backend.wasm (sha256 ${sha256})\n`)
}

await main()
