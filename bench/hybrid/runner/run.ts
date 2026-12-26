import assert from "node:assert/strict"
import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { cpus, tmpdir, totalmem } from "node:os"
import { join } from "node:path"
import { cancellation, request, revision, sha, stopGraceMs, type Arm, type Receipt, type Request, type Scenario } from "./contract"
import { env, gone, live, markers } from "./controller"

const root = mkdtempSync(join(tmpdir(), "aboiteau-supervision-"))
const exe = join(root, "fixture")
const repetitions = 30
const faults = ["failed", "overflow", "timeout", "cancel", "lostReply", "lostOwner"] as const
type Case = Scenario | "lostReply" | "lostOwner"

function build() {
  const go = Bun.which("go")
  assert.ok(go)
  const options = { env: { ...env, GOTOOLCHAIN: "local", GOPROXY: "off", GOSUMDB: "off", GOENV: "off",
    GO111MODULE: "off", GOCACHE: join(root, "cache"), CGO_ENABLED: "0" } }
  const version = Bun.spawnSync([go, "version"], options).stdout.toString().trim()
  assert.ok(version.startsWith("go version go1.25.6 "))
  const started = performance.now()
  const compiled = Bun.spawnSync([go, "build", "-trimpath", "-o", exe, join(import.meta.dir, "supervisor.go")], options)
  assert.ok(compiled.success, compiled.stderr.toString())
  return { version, buildMs: performance.now() - started, bytes: statSync(exe).size, sha256: sha(readFileSync(exe)) }
}

async function waitFile(path: string) {
  const end = performance.now() + 3000
  while (!existsSync(path) || !statSync(path).size) {
    assert.ok(performance.now() < end, "fixture marker deadline")
    await Bun.sleep(2)
  }
}

function launch(cwd: string, arm: Arm) {
  const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", join(import.meta.dir, "controller.ts"), arm],
    { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  return {
    async stop() {
      assert.equal(child.exitCode, null)
      child.kill("SIGKILL")
      await child.exited
      assert.equal(child.signalCode, "SIGKILL")
    },
    async reply() {
      const [code, text, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
      if (code !== 0) throw new Error(`controller ${code}: ${error.match(/error: [^\n]+/)?.[0]?.slice(0, 90) ?? "failed"}`)
      return JSON.parse(text)
    },
  }
}

function tree(dir: string) {
  const pids = ["0.starts", "leaf", "supervisor"].flatMap(name => markers(join(dir, name)))
  assert.equal(pids.length, 3)
  return pids
}

async function cancel(dir: string, arm: Arm, item: Request, lostOwner: boolean) {
  const first = launch(dir, arm)
  await waitFile(join(dir, "leaf"))
  const pids = tree(dir)
  assert.ok(pids.every(live))
  if (lostOwner) {
    await first.stop()
    assert.deepEqual(await launch(dir, arm).reply(), { status: "unknown" })
    assert.ok(pids.every(live))
  }
  const requested = performance.now()
  writeFileSync(join(dir, "cancel"), cancellation(item))
  if (!lostOwner) await recorded(first, dir)
  const stopMs = await gone(pids, requested)
  if (lostOwner) {
    const recovered = await launch(dir, arm).reply()
    const terminal = JSON.parse(readFileSync(join(dir, `terminal-${item.operationID}.json`), "utf8"))
    assert.equal(terminal.outcome, "cancel")
    assert.deepEqual(recovered.receipts, [terminal])
    assert.equal(recovered.status, "recovered")
    assert.equal(recovered.digest, sha(JSON.stringify([terminal])))
  }
  return { status: lostOwner ? "recovered" : "recorded", stopMs }
}

async function recorded(first: ReturnType<typeof launch>, dir: string) {
  const result = await first.reply()
  assert.equal(result.status, "recorded")
  assert.equal(result.digest, sha(readFileSync(join(dir, "receipt"))))
}

async function control(dir: string, arm: Arm, kind: Case, item: Request) {
  // Conservative: include controller startup, supervisor launch and reply in the deadline check.
  const deadline = performance.now() + item.timeoutMs
  if (kind === "cancel" || kind === "lostOwner") return cancel(dir, arm, item, kind === "lostOwner")
  const first = launch(dir, arm)
  if (kind === "lostReply") {
    await waitFile(join(dir, "sealed"))
    await first.stop()
    const recovered = await launch(dir, arm).reply()
    assert.equal(recovered.status, "recovered")
    assert.equal(recovered.digest, sha(readFileSync(join(dir, "receipt"))))
    return { status: "recovered" }
  }
  await recorded(first, dir)
  if (kind === "timeout") return { status: "recorded", stopMs: await gone(tree(dir), deadline) }
  return { status: "recorded" }
}

async function trial(arm: Arm, kind: Case, batch: Request[]) {
  const dir = mkdtempSync(join(root, "trial-"))
  linkSync(exe, join(dir, "fixture"))
  writeFileSync(join(dir, "batch.json"), JSON.stringify(batch))
  if (kind === "lostReply") writeFileSync(join(dir, "drop"), "pause")
  const observation = await control(dir, arm, kind, batch[0])
  assert.equal(markers(join(dir, "supervisor")).length, 1)
  const starts = batch.map((_, i) => markers(join(dir, `${i}.starts`)))
  const effects = batch.map((_, i) => markers(join(dir, `${i}.effect`)))
  const terminals = batch.map(item => join(dir, `terminal-${item.operationID}.json`))
  assert.equal(terminals.filter(existsSync).length, observation.status === "unknown" ? 0 : batch.length)
  for (const [i, item] of batch.entries()) {
    assert.equal(starts[i].length, 1)
    assert.deepEqual(effects[i], item.scenario === "complete" ? starts[i] : [])
  }
  const leaf = markers(join(dir, "leaf"))
  assert.equal(leaf.length, Number(["cancel", "timeout"].includes(batch[0].scenario)))
  assert.ok(![...starts.flat(), ...leaf].some(live))
  assert.ok(!existsSync(join(dir, "late")))
  const counts = { ...observation, starts: starts.length, effects: effects.flat().length, descendantsGone: leaf.length }
  if (kind === "lostOwner") return counts
  const { receipts, ...metrics } = await Bun.file(join(dir, "receipt")).json()
  return { ...counts, ...metrics, operations: receipts.map((r: Receipt) => ({
    elapsedNs: r.elapsedNs, outcome: r.outcome, exitCode: r.exitCode, stdoutBytes: r.stdout.bytes, stderrBytes: r.stderr.bytes,
  })) }
}

async function sample(arm: Arm, kind: Case, i: number, batch: Request[]) {
  const key = { kind, i, arm, input: sha(JSON.stringify(batch)) }
  try { return { ...key, ...await trial(arm, kind, batch) } }
  catch (error) {
    const failure = error instanceof Error ? error.name : "unknown"
    console.error(kind, i, arm, failure)
    return { ...key, failure }
  }
}

async function compare() {
  const samples = []
  for (const kind of ["complete", ...faults] as const) {
    for (let i = 0; i < (kind === "complete" ? repetitions : 3); i++) {
      const scenario = kind === "lostReply" ? "complete" : kind === "lostOwner" ? "cancel" : kind
      const pair = `${kind}:${i}`
      const batch = [request(scenario, 0, pair)]
      if (kind === "complete") batch.push(request(scenario, 1, pair))
      const order: Arm[] = i % 2 ? ["go", "bun"] : ["bun", "go"]
      for (const arm of order) samples.push(await sample(arm, kind, i, batch))
    }
  }
  return samples
}

try {
  assert.equal(process.argv.length, 2)
  const native = build()
  const sources = ["contract.ts", "controller.ts", "worker.ts", "supervisor.go", "run.ts", "../../../scripts/workspace-check-docker.ts"]
  const manifest = Object.fromEntries(sources.map(path => [path, sha(readFileSync(join(import.meta.dir, path)))]))
  const host = { os: process.platform, arch: process.arch, cpu: cpus()[0].model, logical: cpus().length, memory: totalmem(),
    bun: Bun.version, bunBytes: statSync(process.execPath).size, bunSHA256: sha(readFileSync(process.execPath)) }
  const samples = await compare()
  const failures = samples.filter(row => "failure" in row).length
  console.log(JSON.stringify({ version: 2, scope: "offline supervision only", stopGraceMs, revision, native, host, manifest, repetitions, failures, samples }))
  if (failures) process.exitCode = 1
} finally {
  rmSync(root, { recursive: true, force: true })
}
