import { lstat, realpath } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import { inspectInstall } from "./diagnostics"
import { checkHost, serve } from "./host"
import { assertOutsideBundle, readSignatureFile, readTrustFile } from "./attestation"
import { verifyBundle, verifyReleaseAttestation } from "./manifest"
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
  if (command === "inspect") return report
  const check = { ...report, signatureStatus: "not_checked" }
  if (!report.ok) return check
  await requireExecutable(join(root, "current"))
  return { ...check, version: INSTALL_VERSION, ...await checkHost(join(root, "state")) }
}

async function start() {
  const state = process.env.STATE_DIRECTORY
  if (!state || !isAbsolute(state)) throw new Error("Private state required")
  if (await stateVersion(state) !== initialDataVersion) throw new Error("Incompatible state")
  return serve(state)
}

async function attested(bundle: string, signaturePath: string, trustPath: string) {
  const manifest = await verifyBundle(bundle)
  await assertOutsideBundle(bundle, signaturePath, "signature")
  await assertOutsideBundle(bundle, trustPath, "trust")
  const signature = await readSignatureFile(signaturePath)
  const trust = await readTrustFile(trustPath)
  return verifyReleaseAttestation({ bundleDir: bundle, manifest, signature, trust })
}

function requireAbsolute(...paths: string[]) {
  if (!paths.every(path => isAbsolute(path))) throw new Error("Absolute paths required")
}

async function verifyCommand(args: string[]) {
  const [, bundleDir = "", signaturePath = "", trustPath = ""] = args
  requireAbsolute(bundleDir, signaturePath, trustPath)
  return attested(bundleDir, signaturePath, trustPath)
}

async function installAttested(root: string, bundle: string, signaturePath: string, trustPath: string) {
  requireAbsolute(bundle, signaturePath, trustPath)
  await attested(bundle, signaturePath, trustPath)
  return install(root, bundle)
}

async function installCommand(args: string[], root: string, bundle: string) {
  requireAbsolute(bundle)
  if (args.length === 3) return install(root, bundle)
  if (args.length !== 5) throw new Error("Invalid arguments")
  const [, , , signaturePath = "", trustPath = ""] = args
  return installAttested(root, bundle, signaturePath, trustPath)
}

async function run(args: string[]) {
  const [command, root = "", bundle = ""] = args
  if (command === undefined) return start()
  if (command === "verify") return args.length === 4 ? verifyCommand(args) : Promise.reject(new Error("Invalid arguments"))
  if (!isAbsolute(root)) throw new Error("Absolute root required")
  if (args.length === 2) return operate(command, root)
  if (command !== "install") throw new Error("Invalid arguments")
  return installCommand(args, root, bundle)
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
