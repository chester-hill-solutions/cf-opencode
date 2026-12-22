import { validateWorkflows } from "./workflow-report"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { evidenceMatrix } from "../workflows/matrix"
import { inventory } from "../workflows/check"
import { corpus, fresh, validate, type Host, type Run } from "./contract"

const command = "bun --no-env-file --no-install bench/hybrid/conformance/run.ts"
const limits = {
  fullQualification: false, prerequisites: [475, 469],
  unverified: ["portable PGlite controller", "tenant identity and settlement", "native and interactive execution",
    "session recovery", "hosted deployment", "other #482 workflows"],
}

type Inventory = ReturnType<typeof inventory>
function requireEntry(entries: Inventory["registrations"], id: string, workflow = "files") {
  const matches = entries.filter(entry => entry.id === id)
  const [first] = matches
  if (matches.length !== 1 || first?.workflow !== workflow || first.status !== "current") {
    throw Error("Unmapped or disabled #482 registration")
  }
}

export function coverage(source: Inventory) {
  const row = source.workflows.find(workflow => workflow.id === "files")
  if (row?.mode !== "scoped" || row.status !== "current" || row.candidate !== "edit") {
    throw Error("Missing or disabled #482 files workflow")
  }
  for (const id of [corpus.edit, corpus.inspect]) {
    if (!row.entries.includes(id)) throw Error("Missing #482 files binding")
    requireEntry(source.registrations, id)
  }
  return {
    registrations: [corpus.edit, corpus.inspect],
    disabled: source.workflows.filter(item => item.status === "disabled").map(item => item.id),
    proposed: source.workflows.filter(item => item.status === "proposed").map(item => item.id),
    otherWorkflows: source.workflows.length - 1,
  }
}

export function workflowCoverage(source: Inventory) {
  const routes = [
    ["submit", "POST", "messages"], ["replay", "POST", "messages/replay"],
    ["cancel", "POST", "turns/:id/cancel"], ["approval", "POST", "permissions/:id"],
    ["observe", "GET", "events"], ["observe", "GET", "turns"],
    ["observe", "GET", "turns/:id"], ["observe", "GET", "turns/:id/reply"],
  ] as const
  const registrations = routes.map(([workflow, method, suffix]) => {
    const id = method + ":/api/conversations/:key/" + suffix
    const row = source.workflows.find(entry => entry.id === workflow)
    if (row?.status !== "current" || !row.entries.includes(id)) throw Error("Missing #482 binding for " + id)
    requireEntry(source.registrations, id, workflow)
    return id
  })
  return { registrations, cases: ["two conversations competing for one agent's last allocation", "queued cancellation", "one-time approval, settled usage and retained reply", "expired approval cleanup and unknown retry parity", "lost approval acknowledgement typed-missing cleanup and unknown retry parity", "authenticated read-only turn list", "SSE reconnect exact replay, retention reset and read isolation", "keyed queue drain from durable wakes after restart with one settled turn per tenant"], restart: true }
}

const commands = {
  bun: [process.execPath, "--no-env-file", "--no-install", "bench/hybrid/conformance/bun-host.ts"],
  worker: ["node_modules/.bin/vitest", "run", "--config", "bench/hybrid/conformance/vitest.config.ts",
    "--maxWorkers=1", "--reporter=verbose", "--no-color", "test/portable-conformance.test.ts"],
}

function hostCommand(host: Host, workflows: boolean) {
  if (!workflows) return commands[host]
  const entry = host === "worker" ? "test/port-qualification.test.ts" : "tests/port-qualification.test.ts"
  const prefix = commands[host].slice(0, -1)
  if (host === "bun") prefix.push("test")
  return [...prefix, entry, "-t", "shared"]
}

async function invoke(host: Host, run: Run, workflows: boolean) {
  let home: string | undefined
  let peakRSSBytes: number | null = null
  try {
    home = mkdtempSync(join(tmpdir(), "scoped-host-"))
    const child = Bun.spawnSync({
      cmd: hostCommand(host, workflows), timeout: 90_000, killSignal: "SIGKILL", stdout: "pipe", stderr: "pipe", stdin: "ignore",
      env: { PATH: process.env.PATH, HOME: home, CONFORMANCE_RUN: JSON.stringify(run), NO_COLOR: "1",
        WRANGLER_SEND_METRICS: "false", npm_config_offline: "true" },
    })
    peakRSSBytes = child.resourceUsage.maxRSS || null
    if (!child.success) {
      const reason = child.signalCode ? "interrupted or timed out" : "host command failed"
      const fix = host === "worker" ? "Check local workerd installation and loopback access." : "Check Bun and SQLite storage."
      return { host, passed: false, blocker: reason + ". " + fix, peakRSSBytes }
    }
    const output = child.stdout.toString()
    const evidence = workflows ? validateWorkflows(run, host, output) : await validate(run, host, output)
    return { host, passed: true, evidence, peakRSSBytes }
  } catch {
    return { host, passed: false, blocker: "Missing backend or invalid evidence. Check frozen inputs and rerun.", peakRSSBytes }
  } finally {
    if (home) rmSync(home, { recursive: true, force: true })
  }
}

export async function paired(workflows = false) {
  const source = inventory()
  const scope = workflows ? workflowCoverage(source) : coverage(source)
  const matched = await evidenceMatrix(source)
  const matchedEvidenceAdmission = {
    protocol: matched.protocol,
    status: matched.matched.status,
    reason: matched.matched.reason,
    independentNativeQualification: matched.matched.independentNativeQualification,
  }
  const run = fresh()
  const hosts = []
  for (const host of ["worker", "bun"] as const) {
    const start = performance.now()
    const outcome = await invoke(host, run, workflows)
    hosts.push({
      ...outcome,
      elapsedMs: Math.ceil(performance.now() - start),
      elapsedBoundary: "child launch through receipt validation; includes host startup",
      resourceBoundary: "child process maxRSS from Bun spawnSync; excludes descendants; null when unavailable",
    })
  }
  return { scope, hosts, scopedPass: hosts.length === 2 && hosts.every(item => item.passed), matchedEvidenceAdmission }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const workflows = args.length === 1 && args[0] === "--workflows"
  const header = workflows
    ? { schema: "scoped-workflows/v1", profile: "private-fetch-pr-smoke", command: command + " --workflows", ...limits }
    : { schema: "scoped-conformance/v2", profile: "scoped-edit-pr-smoke", command, ...limits }
  if (args.length === 1 && args[0] === "--qualify") {
    const matched = await evidenceMatrix(inventory())
    console.log(JSON.stringify({ ...header, matchedEvidenceAdmission: matched.matched, profile: "full", command: command + " --qualify", status: "blocked",
      blocker: "Requires #475, #469 and full #482 coverage. The scoped edit smoke cannot qualify either host." }))
    process.exit(1)
  }
  if (args.length && !workflows) {
    console.error("Usage: " + command + " [--workflows | --qualify]")
    process.exit(2)
  }
  try {
    const report = await paired(workflows)
    console.log(JSON.stringify({ ...header, ...report }))
    if (!report.scopedPass) process.exitCode = 1
  } catch {
    console.log(JSON.stringify({ ...header, scopedPass: false, blocker: "Check #482 inventory and local fixture directories." }))
    process.exitCode = 1
  }
}
