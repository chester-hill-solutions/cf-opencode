import { lstat, realpath } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import { inspectInstall } from "./diagnostics"
import { checkHost, serve } from "./host"
import { verifyBundle } from "./manifest"
import { activateRelease, initialDataVersion, rollbackRelease, stateVersion } from "./release"
import { renderUnit } from "./service"

declare const INSTALL_VERSION: string

async function requireExecutable(directory: string) {
  const binary = join(directory, "bin/aboiteau")
  if (await realpath(binary) !== await realpath(process.execPath)) throw new Error("Wrong executable")
  const info = await lstat(binary)
  if (!info.isFile() || !(info.mode & 0o100)) throw new Error("Invalid executable")
}

async function install(root: string, bundle: string) {
  await requireExecutable(bundle)
  const manifest = await verifyBundle(bundle)
  if (manifest.version !== INSTALL_VERSION) throw new Error("Mismatched version")
  const { changed } = await activateRelease(root, bundle)
  return { ok: true, changed, version: INSTALL_VERSION }
}

async function operate(command: string, root: string) {
  if (command === "rollback") {
    await rollbackRelease(root)
    return { ok: true }
  }
  if (command === "service") {
    const report = await inspectInstall(root)
    if (!report.ok) throw new Error("Invalid installation")
    const state = join(root, "state")
    return { ok: true, unit: renderUnit({ root, statePath: state }) }
  }
  if (command !== "check" && command !== "inspect") throw new Error("Unknown operation")
  const report = await inspectInstall(root)
  if (!report.ok) process.exitCode = 1
  if (!report.ok || command === "inspect") return report
  await requireExecutable(join(root, "current"))
  return { ...report, version: INSTALL_VERSION, ...await checkHost(join(root, "state")) }
}

async function start() {
  const state = process.env.STATE_DIRECTORY
  if (!state || !isAbsolute(state)) throw new Error("Private state required")
  if (await stateVersion(state) !== initialDataVersion) throw new Error("Incompatible state")
  return serve(state)
}

async function run(args: string[]) {
  const [command, root = "", bundle = ""] = args
  if (command === undefined) return start()
  if (!isAbsolute(root)) throw new Error("Absolute root required")
  if (args.length === 2) return operate(command, root)
  if (args.length === 3 && command === "install" && isAbsolute(bundle)) return install(root, bundle)
  throw new Error("Invalid arguments")
}

try {
  if (process.getuid?.() === 0) throw new Error("Unprivileged user required")
  process.umask(0o077)
  const result = await run(process.argv.slice(2))
  if (result) console.log(JSON.stringify(result))
} catch (error) {
  const reason = error instanceof Error ? error.message.slice(0, 200) : "unknown failure"
  console.error(JSON.stringify({ ok: false, error: "Check command arguments, verified bundle, private state and listener availability.", reason }))
  process.exitCode = 1
}
