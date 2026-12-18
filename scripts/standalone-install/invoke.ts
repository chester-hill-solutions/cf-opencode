import { join } from "node:path"
import { execute, verifyExecutable } from "../portability/offline"

export const executable = (base: string) => join(base, "bin/aboiteau")

export function buildGuard(path: string, source = "scripts/portability/offline-network.c") {
  execute("Build network guard", "cc", ["-Wall", "-Werror", "-o", path, source])
}

/** Run an installed executable through a verified network guard with isolated home, temp and cache. */
export function runGuarded(options: {
  label: string
  guard: string
  guardDigest: string
  binary: string
  binaryDigest: string
  args: string[]
  cwd: string
  expectedExit?: 0 | 1
}) {
  verifyExecutable(options.guard, options.guardDigest)
  verifyExecutable(options.binary, options.binaryDigest)
  const env = {
    HOME: options.cwd, TMPDIR: options.cwd, BUN_INSTALL_CACHE_DIR: options.cwd, XDG_CACHE_HOME: options.cwd,
  }
  return execute(options.label, options.guard, [options.binary, ...options.args], {
    cwd: options.cwd, env, expectedExit: options.expectedExit ?? 0,
  })
}
