import { closeSync, constants, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { guidance, prepare, trials, type Delivery, type Trial } from "./envelope"

const image = "oven/bun@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643"
const root = resolve(import.meta.dir, "../../../../..")
const harness = "bench/hybrid/standalone/pglite"
const stop = "Dispatch disabled. Never resubmit. Check the original receipts and independent outcomes."
const runGuard = 'import {guard} from "./guard.ts"; guard()'
const runtime = ["bun", "--no-env-file", "--no-install", "-e"]

function codeOnly() {
  const tar = Bun.spawnSync(["tar", "-cf", "-", "scripts/standalone-ledger-owner.ts", "scripts/standalone-ledger-schema.ts",
    "scripts/standalone-ledger-migration.ts", "scripts/standalone-state-lock.ts",
    "scripts/standalone-workspace-ledger.ts", "src/archive-crypto.ts",
    ...["journal/authority.ts", "journal/controller.ts", "restore/restore.ts", "restore/envelope.ts",
      "restore/receiver.ts"].map(name => harness + "/" + name),
    "-C", harness, "node_modules/@electric-sql/pglite/package.json", "-C", "volume", "guard.ts",
  ], { cwd: root, timeout: 10_000, stderr: "ignore" })
  if (!tar.success || tar.stdout.length > 512 * 1024) throw new Error("Cannot stage the fixed receiver sources")
  return tar.stdout
}

function docker(dir: string, args: string[], input?: string) {
  const fd = input ? openSync(dir + "/" + input, constants.O_RDONLY | constants.O_NOFOLLOW) : undefined
  try {
    const call = Bun.spawnSync(["docker", "--host=unix:///var/run/docker.sock", ...args], {
      env: { HOME: dir, PATH: process.env.PATH }, stdin: fd ?? "ignore",
      stdout: "pipe", stderr: "ignore", timeout: 20_000,
    })
    if (!call.success) throw new Error("Local container command failed")
    return call.stdout.toString().trim()
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function isolated(dir: string, parts: string[]) {
  const cid = dir + "/cid"
  try {
    // Auto-removal and a bounded lifetime also cover loss of the host runner.
    docker(dir, ["run", "--pull=never", "--rm", "--detach", "--cidfile", cid, "--network", "none",
      "--read-only", "--user", "1000:1000", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--pids-limit=80", "--memory=512m", "--tmpfs", "/tmp:rw,size=112m,mode=1777",
      "--tmpfs", "/case:rw,size=128m,mode=1777", "--workdir", "/tmp", "--entrypoint", "/bin/sh",
      image, "-ec", "exec sleep 150"])
    const id = readFileSync(cid, "utf8").trim()
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("No container identity")
    const mounts = JSON.parse(docker(dir, ["inspect", "--format", "{{json .Mounts}}", id]))
    if (!Array.isArray(mounts) || mounts.some(mount => mount.Type !== "tmpfs")) throw new Error("Unexpected mount")
    const exec = ["exec", "-i", id]
    const setup = "test ! -e /var/run/docker.sock; test ! -e /run/docker.sock; test -x /usr/bin/flock; " +
      "umask 077; tar -xf -; mkdir /case/inbox"
    docker(dir, [...exec, "/bin/sh", "-ec", setup], "sources")
    docker(dir, [...exec, ...runtime, runGuard])
    for (const part of parts) {
      docker(dir, [...exec, "/bin/sh", "-ec", "set -C; umask 077; cat > /case/inbox/" + part], part)
    }
    const code = runGuard + '; import {receive} from "./' + harness +
      '/restore/receiver.ts"; console.log(JSON.stringify(await receive("/case/inbox")))'
    return JSON.parse(docker(dir, [...exec, ...runtime, code]))
  } finally {
    if (existsSync(cid)) {
      const id = readFileSync(cid, "utf8").trim()
      if (/^[a-f0-9]{64}$/.test(id)) docker(dir, ["rm", "--force", id])
    }
  }
}

function stage(dir: string, parts: Delivery, sources: Buffer) {
  try {
    for (const [part, data] of Object.entries({ sources, ...parts })) {
      if (data) writeFileSync(dir + "/" + part, data, { flag: "wx", mode: 0o600 })
    }
    return parts.key ? ["archive", "receipts", "reference", "key"] : ["archive", "receipts", "reference"]
  } finally {
    parts.key?.fill(0)
  }
}

class VerificationFailure extends Error {}

export function failureAdvice(error: unknown) {
  return error instanceof VerificationFailure
    ? "Unexpected recovery result. Keep the target offline and verify the backup, key and receipts for this run."
    : "Rehearsal could not run. Check Linux, Bun 1.4.5, local Docker, the cached image, harness install and flock."
}

function milliseconds(value: unknown) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) {
    throw new VerificationFailure("Invalid recovery timing")
  }
  return value
}

// Never pass arbitrary container output, keys, references or paths to the operator.
export function publicReport(name: Trial, result: Record<string, unknown>) {
  const outcome = trials[name]
  if (!result || result.dispatchEnabled !== false || result.outcome !== outcome) throw new VerificationFailure("Unexpected result")
  const check = { name, outcome, next: guidance[outcome] }
  if (outcome !== "complete" && outcome !== "stale") return check
  const expected = outcome === "stale"
    ? [3, 2, ["op-1"], ["op-2"], ["op-3"]]
    : [2, 2, ["op-1", "op-2"], [], []]
  const { acknowledged, restored, unresolvedHeld, resolvedSinceBackup, missingAcknowledged } = result
  const observed = [acknowledged, restored, unresolvedHeld, resolvedSinceBackup, missingAcknowledged]
  if (result.staleReaderRefused !== true || !isDeepStrictEqual(observed, expected)) throw new VerificationFailure("Recovery mismatch")
  const backupAgeMs = milliseconds(result.backupAgeMs)
  const recoveryMs = milliseconds(result.recoveryMs)
  return { ...check, acknowledged, restored, unresolvedHeld, resolvedSinceBackup, missingAcknowledged, backupAgeMs, recoveryMs }
}

async function trial(name: Trial, sources: Buffer) {
  const dir = mkdtempSync("/tmp/port-sealed-")
  try {
    const result = isolated(dir, stage(dir, await prepare(name), sources))
    return publicReport(name, result)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  console.error(stop)
  if (process.argv.length !== 2) {
    console.error("No paths or arguments accepted. Run bun --no-env-file --no-install restore/sealed.ts")
    process.exit(2)
  }
  let current = "setup"
  try {
    if (Bun.version !== "1.4.5" || process.platform !== "linux") throw new Error("Unsupported host")
    const sources = codeOnly()
    const cases = []
    for (const name of Object.keys(trials) as Trial[]) {
      current = name
      const report = await trial(name, sources)
      console.error(name, report.next)
      cases.push(report)
    }
    console.log(JSON.stringify({ scope: "isolated local containers", dispatchEnabled: false, cases }))
  } catch (error) {
    console.error("Stopped at", current, failureAdvice(error), stop)
    process.exitCode = 1
  }
}
