/**
 * Build the Blood backend (blood/backend) to WebAssembly.
 *
 * `bun run build:blood --check` tests and compares without overwriting.
 * `bun run build:blood` refreshes the output committed as
 * blood/backend/aboiteau_backend.wasm so typecheck, tests and deploys work
 * without the Blood toolchain installed. See docs/blood-backend.md.
 */
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { existsSync, renameSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { resolve } from "node:path"
import { checkBloodAbi } from "./blood-abi"

const root = resolve(import.meta.dir, "..")
const workspace = resolve(root, "blood")
const wasmPath = resolve(workspace, "backend/aboiteau_backend.wasm")

function findBlood(): string {
  const candidates = [
    process.env.BLOOD_BIN,
    Bun.which("blood"),
    resolve(homedir(), ".blood/bin/blood"),
  ].filter((value): value is string => Boolean(value))
  for (const candidate of candidates) {
    if (existsSync(candidate)) return resolve(candidate)
  }
  throw new Error("No blood compiler found. Install it from https://github.com/anomalyco/blood or set BLOOD_BIN.")
}

const check = process.argv[2] === "--check"
if (process.argv.length !== (check ? 3 : 2)) throw new Error("Usage: bun scripts/build-blood.ts [--check]")
const blood = findBlood()
const version = execFileSync(blood, ["--version"], { encoding: "utf8" }).trim()
if (!/^blood 0\.0\.26(?: |$)/.test(version)) throw new Error(`Expected Blood 0.0.26, got ${version}`)
console.log(version)

// Blood 0.0.26 requires its cache outside the checkout.
const temp = mkdtempSync(resolve(tmpdir(), "aboiteau-build-"))
try {
  const output = resolve(temp, "backend.wasm")
  // BLOOD_WASM_LD accepts an executable path.
  // Compact padded relocation operands only on this stripped release link.
  const linker = resolve(temp, "wasm-ld")
  writeFileSync(linker, `#!/bin/sh
# macOS clears DYLD_* when invoking /bin/sh; restore the pinned bottle path.
export DYLD_LIBRARY_PATH="$ABOITEAU_LINK_LIBS"
exec "$ABOITEAU_LINKER" --compress-relocations --strip-debug "$@"
`, { mode: 0o700 })
  function run(...args: string[]) {
    execFileSync(blood, args, {
      cwd: workspace,
      env: {
        ...process.env, BLOOD_DB: resolve(temp, "db"), BLOOD_WASM_LD: linker,
        ABOITEAU_LINKER: process.env.BLOOD_WASM_LD || "wasm-ld",
        ABOITEAU_LINK_LIBS: process.env.DYLD_LIBRARY_PATH ?? "",
      },
      stdio: "inherit",
    })
  }
  run("load", ".")
  if (check) {
    run("check")
    run("lint")
    run("test", "--engine", "native")
  }
  run("build", "aboiteau.backend.main", "--target", "wasm32-unknown-unknown", "--emit", "cdylib", "-o", output)
  const wasm = readFileSync(output)
  checkBloodAbi(wasm, resolve(root, "src/blood/wasm-exports.ts"))
  const sha256 = createHash("sha256").update(wasm).digest("hex")
  console.log(`Blood Wasm: ${wasm.byteLength} bytes, sha256 ${sha256}`)
  if (check) {
    if (!wasm.equals(readFileSync(wasmPath))) {
      throw new Error("Stale blood/backend/aboiteau_backend.wasm. Run bun run build:blood with Homebrew arm64_sequoia LLVM/LLD 23.1.8 (docs/blood-backend.md).")
    }
  } else {
    renameSync(output, wasmPath)
  }
} finally {
  rmSync(temp, { recursive: true, force: true })
}
