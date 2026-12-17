import { strict as assert } from "node:assert"
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statfsSync, writeFileSync } from "node:fs"
import { get } from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { execute, fingerprint, verifyExecutable } from "../portability/offline"
import { verifyBundle } from "./manifest"

const executable = (base: string) => join(base, "bin/aboiteau")
const address = "127.0.0.1:8787"

function health(headers: Record<string, string>) {
  return new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
    const request = get("http://" + address + "/health", {
      agent: false, headers, signal: AbortSignal.timeout(2000),
    }, response => {
      let body = ""
      response.setEncoding("utf8")
      response.on("data", chunk => { body += chunk })
      response.on("error", reject)
      response.on("end", () => resolve({ status: response.statusCode, body }))
    })
    request.on("error", reject)
  })
}

async function loopback(binary: string, cwd: string, state: string) {
  const child = Bun.spawn([binary], {
    cwd, env: { HOME: cwd, TMPDIR: cwd, STATE_DIRECTORY: state },
    stdout: "pipe", stderr: "ignore",
  })
  const timer = setTimeout(() => child.kill("SIGKILL"), 15000)
  try {
    const first = await child.stdout.getReader().read()
    const start = JSON.parse(new TextDecoder().decode(first.value))
    assert.equal(start.listening, address)
    assert.equal(start.recovered, true)
    for (const header of ["forwarded", "x-forwarded-for", "x-real-ip", "cf-connecting-ip", "origin", "host"]) {
      assert.equal((await health({ [header]: "untrusted.invalid" })).status, 403)
    }
    assert.deepEqual(await health({ origin: "http://" + address }), { status: 200, body: "ok" })
  } finally {
    child.kill("SIGTERM")
    const code = await child.exited
    clearTimeout(timer)
    assert.equal(code, 0)
  }
}

async function rehearse(first: string, next: string, sockets: boolean) {
  const old = await verifyBundle(first)
  const update = await verifyBundle(next)
  assert.notEqual(old.version, update.version)
  const before = fingerprint(executable(first))
  const after = fingerprint(executable(next))
  const stage = mkdtempSync(join(tmpdir(), "aboiteau-rehearsal-"))
  try {
    const guard = join(stage, "deny")
    execute("Build guard", "cc", ["-Wall", "-Werror", "-o", guard, "scripts/portability/offline-network.c"])
    const guardDigest = fingerprint(guard)
    for (const trial of [1, 2]) {
      const space = statfsSync(stage)
      assert.ok(space.bavail * space.bsize > 512 * 1024 * 1024, "Insufficient storage")
      const root = join(stage, "root-" + trial)
      mkdirSync(root, { mode: 0o700 })
      const current = join(root, "current")
      const state = join(root, "state")
      function invoke(base: string, digest: string, command: string, options: { bundle?: string; expectedExit?: 1 } = {}) {
        const { bundle, expectedExit = 0 } = options
        const cwd = mkdtempSync(join(stage, "empty-"))
        const binary = realpathSync(executable(base))
        verifyExecutable(guard, guardDigest)
        verifyExecutable(binary, digest)
        const args = [binary, command, root]
        if (bundle) args.push(bundle)
        const output = execute(command, guard, args, {
          cwd, expectedExit, env: { HOME: cwd, TMPDIR: cwd, BUN_INSTALL_CACHE_DIR: cwd, XDG_CACHE_HOME: cwd },
        })
        if (expectedExit === 1 && command !== "inspect") return
        const result = JSON.parse(output)
        assert.equal(result.ok, expectedExit === 0)
        return result
      }
      assert.equal(invoke(first, before, "install", { bundle: first }).changed, true)
      const database = join(state, "workspace-tools.sqlite")
      const inode = lstatSync(database).ino
      async function check(version: string, digest: string, recovered: boolean) {
        const result = invoke(current, digest, "check")
        assert.equal(result.version, version)
        assert.equal(result.recovered, recovered)
        assert.equal(result.health, 200)
        assert.equal(result.syntheticLimit, 429)
        assert.equal(result.database, "private")
        assert.equal(lstatSync(database).ino, inode)
        if (sockets) await loopback(executable(current), mkdtempSync(join(stage, "local-")), state)
        console.log(JSON.stringify({ trial, version, digest, recovered, sockets, maintenance: result.maintenance }))
      }
      await check(old.version, before, false)
      assert.equal(invoke(first, before, "install", { bundle: first }).changed, false)
      await check(old.version, before, true)
      assert.equal(invoke(next, after, "install", { bundle: next }).changed, true)
      await check(update.version, after, true)
      invoke(current, after, "rollback")
      await check(old.version, before, true)
      const marker = join(state, "data-version")
      const incompatible = String(Math.max(old.data.max, update.data.max) + 1) + "\n"
      writeFileSync(marker, incompatible)
      invoke(next, after, "install", { bundle: next, expectedExit: 1 })
      invoke(current, before, "rollback", { expectedExit: 1 })
      const report = invoke(current, before, "inspect", { expectedExit: 1 })
      assert.match(report.errors[0], /compatible/)
      assert.equal(realpathSync(current), join(realpathSync(root), "releases", old.version))
      assert.equal(readFileSync(marker, "utf8"), incompatible)
      assert.equal(lstatSync(database).ino, inode)
      console.log(JSON.stringify({ trial, incompatibleState: "refused", selection: "unchanged" }))
      rmSync(root, { recursive: true })
    }
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

const [, , first, next, mode, extra] = process.argv
if (!first || !next || (mode !== "offline" && mode !== "loopback") || extra !== undefined ||
    process.platform !== "linux" || process.getuid?.() === 0)
  throw new Error("Run unprivileged on Linux: rehearse.ts FIRST NEXT offline|loopback")
await rehearse(resolve(first), resolve(next), mode === "loopback")
