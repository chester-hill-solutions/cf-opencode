import { join } from "node:path"
import { execute, verifyExecutable } from "../portability/offline"
import { safeAccountName } from "./account"

export const executable = (base: string) => join(base, "bin/aboiteau")

export function buildGuard(path: string, source = "scripts/portability/offline-network.c") {
  execute("Build network guard", "cc", ["-Wall", "-Werror", "-o", path, source])
}

export interface GuardedInvocation {
  program: string
  args: string[]
  env: Record<string, string>
}

/** Build the direct or sudo-dropped guarded command without executing it. */
export function guardedInvocation(options: {
  guard: string
  binary: string
  args: string[]
  cwd: string
  runAs?: string
}): GuardedInvocation {
  const env = {
    HOME: options.cwd, TMPDIR: options.cwd, BUN_INSTALL_CACHE_DIR: options.cwd, XDG_CACHE_HOME: options.cwd,
  }
  if (options.runAs === undefined) return { program: options.guard, args: [options.binary, ...options.args], env }
  const user = safeAccountName(options.runAs, "guard account")
  if (user === "root") throw new Error("Unprivileged guard account required")
  const assignments = Object.entries(env).map(([key, value]) => key + "=" + value)
  return {
    program: "sudo",
    args: [
      "-n", "-u", user, "--", "/usr/bin/env", "-i", "PATH=/usr/bin:/bin", ...assignments,
      options.guard, options.binary, ...options.args,
    ],
    env: { PATH: "/usr/bin:/bin" },
  }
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
  runAs?: string
}) {
  verifyExecutable(options.guard, options.guardDigest)
  verifyExecutable(options.binary, options.binaryDigest)
  const invocation = guardedInvocation(options)
  return execute(options.label, invocation.program, invocation.args, {
    cwd: options.cwd, env: invocation.env, expectedExit: options.expectedExit ?? 0,
  })
}
