import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { arch, cpus, platform, release, totalmem } from "node:os"
import { byteLimit, checkFaults, digest, fixture, prepare, spin, transform, wasm, type Arm, type Workload } from "./kernel"

const trials = 30
const timeoutMs = 10000
const workloads = ["task", "day"] as const
const arms = ["js", "wasm"] as const
const conditions = ["fresh", "warm"] as const
const flags = ["--no-env-file", "--no-install", import.meta.path]

function sample(arm: Arm, workload: Workload) {
  const { input, expected } = fixture(workload)
  const inputHash = digest(input)
  let engine: ReturnType<typeof prepare> | undefined
  const observations = conditions.map(condition => {
    const cpu = process.cpuUsage()
    const start = performance.now()
    engine ??= prepare(arm)
    const prepared = performance.now()
    const { bytes, copyInMs, copyOutMs } = transform(engine, workload, input)
    const end = performance.now()
    const { user, system } = process.cpuUsage(cpu)
    assert.deepEqual(bytes, expected)
    assert.equal(digest(input), inputHash)
    return { condition, elapsedMs: end - start, transformMs: end - prepared, cpuUs: user + system, copyInMs, copyOutMs }
  })
  assert(engine)
  return { inputHash, outputHash: digest(expected), compileMs: engine.compileMs, instantiateMs: engine.instantiateMs, observations }
}

// A deliberate non-returning loop must never run in the measuring process.
// Require the IPC handshake, then observe actual process exit after SIGKILL.
export function interrupt(arm: Arm, cause: "deadline" | "cancel") {
  return new Promise<{ arm: Arm; cause: string; signal: string; elapsedMs: number }>((resolve, reject) => {
    const child = spawn(process.execPath, [...flags, "loop", arm], {
      env: {}, stdio: ["ignore", "ignore", "ignore", "ipc"], timeout: timeoutMs, killSignal: "SIGKILL",
    })
    let start = 0
    let requested = false
    let timer: ReturnType<typeof setTimeout>
    child.once("error", reject)
    child.once("message", message => {
      if (message !== "ready") return
      start = performance.now()
      timer = setTimeout(() => { requested = child.kill("SIGKILL") }, cause === "deadline" ? 100 : 10)
    })
    child.once("exit", (_, signal) => {
      clearTimeout(timer)
      if (!requested || signal !== "SIGKILL") return reject(new Error("Unconfirmed loop termination"))
      resolve({ arm, cause, signal, elapsedMs: performance.now() - start })
    })
  })
}

function attempt(arm: Arm, workload: Workload, repetition: number) {
  const start = performance.now()
  const child = Bun.spawnSync([process.execPath, ...flags, "sample", arm, workload], {
    env: {}, stdin: "ignore", timeout: timeoutMs, killSignal: "SIGKILL",
  })
  const pairMs = performance.now() - start
  const base = { arm, workload, repetition, pairMs, peakRSSBytes: child.resourceUsage?.maxRSS || null }
  if (!child.success) return { ...base, failure: child.signalCode ?? `exit:${child.exitCode}` }
  const receipt: ReturnType<typeof sample> = JSON.parse(child.stdout.toString())
  return { ...base, ...receipt }
}

export function percentile(values: number[], p: number) {
  if (!values.length || (p === 95 && values.length < 20)) return null
  return [...values].sort((a, b) => a - b)[Math.ceil(values.length * p / 100) - 1]
}

function summarize(rows: ReturnType<typeof attempt>[], arm: Arm, workload: Workload) {
  const matched = rows.filter(row => row.arm === arm && row.workload === workload)
  const successful = matched.filter(row => "observations" in row)
  const samples = successful.flatMap(row => row.observations)
  const phases = conditions.map(condition => {
    const phase = samples.filter(item => item.condition === condition)
    const ms = phase.map(item => item.elapsedMs)
    return {
      condition, valid: ms.length, p50Ms: percentile(ms, 50), p95Ms: percentile(ms, 95),
      medianCpuUs: percentile(phase.map(item => item.cpuUs), 50),
      medianCopyMs: percentile(phase.map(item => item.copyInMs + item.copyOutMs), 50),
    }
  })
  return {
    arm, workload, phases, failedPairs: matched.length - successful.length,
    medianPairMs: percentile(matched.map(row => row.pairMs), 50),
    medianCompileMs: percentile(successful.flatMap(row => row.compileMs ?? []), 50),
    medianPeakRSSBytes: percentile(matched.flatMap(row => row.peakRSSBytes ?? []), 50),
  }
}

async function manifest() {
  const sources = ["compute/kernel.ts", "compute/run.ts", "compat/count.ts", "acceptance.json"]
  const files = await Promise.all(sources.map(async path => {
    const bytes = await Bun.file(`${import.meta.dir}/../${path}`).bytes()
    return { path, bytes: bytes.length, sha256: digest(bytes) }
  }))
  const inputs = workloads.map(workload => {
    const { input, expected } = fixture(workload)
    return { workload, bytes: input.length, inputHash: digest(input), outputHash: digest(expected) }
  })
  return {
    schema: "count-pair/v1", qualification: false, trials, byteLimit, timeoutMs, files, inputs,
    startedAt: new Date().toISOString(), revision: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    host: { os: platform(), release: release(), arch: arch(), cpu: cpus()[0]?.model, logical: cpus().length, ramBytes: totalmem() },
    runtime: { bun: Bun.version, revision: Bun.revision, webkit: process.versions.webkit, bytes: Bun.file(process.execPath).size },
    module: { bytes: wasm.length, sha256: digest(wasm), imports: WebAssembly.Module.imports(new WebAssembly.Module(wasm)) },
  }
}

function verify(rows: ReturnType<typeof attempt>[], inputs: Awaited<ReturnType<typeof manifest>>["inputs"]) {
  for (const row of rows) {
    if ("failure" in row) continue
    const oracle = inputs.find(item => item.workload === row.workload)
    assert.equal(row.inputHash, oracle?.inputHash)
    assert.equal(row.outputHash, oracle?.outputHash)
    assert.deepEqual(row.observations.map(item => item.condition), conditions)
  }
}

async function measure() {
  const frozen = await manifest()
  const faults = checkFaults()
  const interruptions = []
  for (const arm of arms) {
    for (const cause of ["deadline", "cancel"] as const) interruptions.push(await interrupt(arm, cause))
  }
  const rows: ReturnType<typeof attempt>[] = []
  for (let repetition = 1; repetition <= trials; repetition++) {
    const order = repetition % 2 ? arms : [...arms].reverse()
    for (const workload of workloads) {
      for (const arm of order) rows.push(attempt(arm, workload, repetition))
    }
  }
  const summary = workloads.flatMap(workload => arms.map(arm => summarize(rows, arm, workload)))
  verify(rows, frozen.inputs)
  console.log(JSON.stringify({ ...frozen, faults, interruptions, summary, rows }))
  if (summary.some(item => item.failedPairs)) process.exitCode = 1
}

async function main() {
  const [, , command, arm, workload] = process.argv
  if (!command) return measure()
  assert(arm === "js" || arm === "wasm")
  if (command === "loop" && process.send) return spin(arm)
  assert(command === "sample" && (workload === "task" || workload === "day"))
  console.log(JSON.stringify(sample(arm, workload)))
}

if (import.meta.main) await main()
