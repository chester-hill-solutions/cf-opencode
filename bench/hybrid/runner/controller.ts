import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { durableCreate } from "../../../scripts/workspace-check-docker"
import { checkReceipt, sha, stopGraceMs, validateBatch, type Arm, type Receipt, type Request } from "./contract"

export const env = { PATH: "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin", HOME: "/nonexistent", LANG: "C" }

export function live(pid: number) {
  assert.ok(Number.isSafeInteger(pid) && pid > 1)
  try { process.kill(pid, 0); return true }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false
    throw error
  }
}

export function markers(path: string) {
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").map(Number) : []
}

// Include time spent waiting for the supervisor, even if every PID is already absent.
export async function gone(pids: number[], stopAt: number) {
  for (;;) {
    const present = pids.some(live)
    const elapsed = performance.now() - stopAt
    assert.ok(elapsed <= stopGraceMs, "termination observation exceeded grace")
    if (!present) return elapsed
    await Bun.sleep(5)
  }
}

function execute(arm: Arm, batch: Request[]) {
  const command = arm === "bun" ? [process.execPath, "--no-env-file", "--no-install", import.meta.dir + "/worker.ts"] : ["./fixture"]
  const start = process.hrtime.bigint()
  const child = Bun.spawnSync(command, { env, stdin: "ignore", timeout: 10_000, maxBuffer: 256 * 1024 })
  const wallNs = String(process.hrtime.bigint() - start)
  assert.ok(child.success, `supervisor failed (${child.exitCode}, ${child.signalCode})`)
  const receipts: Receipt[] = JSON.parse(child.stdout.toString())
  assert.equal(receipts.length, batch.length)
  receipts.forEach((receipt, i) => checkReceipt(receipt, batch[i]))
  const usage = child.resourceUsage
  return { receipts, wallNs, cpuUs: String(usage.cpuTime.total), maxRSS: usage.maxRSS }
}

async function recoverTerminal(batch: Request[]) {
  const terminal: Receipt[] = []
  for (const item of batch) {
    const path = `terminal-${item.operationID}.json`
    if (!existsSync(path)) return { status: "unknown" }
    const file = Bun.file(path)
    assert.ok(file.size <= 256 * 1024)
    const result = await file.json()
    checkReceipt(result, item)
    terminal.push(result)
  }
  return { status: "recovered", digest: sha(JSON.stringify(terminal)), receipts: terminal }
}

async function reconcile(arm: Arm) {
  const batch: Request[] = await Bun.file("batch.json").json()
  validateBatch(batch)
  const claim = JSON.stringify({ arm, batch })
  // A retained claim without a validated receipt is unknown, never permission to rerun.
  try { await durableCreate(".", "claim", claim) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    assert.equal(await Bun.file("claim").text(), claim)
    if (!existsSync("receipt")) return recoverTerminal(batch)
    const result = await Bun.file("receipt").json()
    assert.equal(result.receipts.length, batch.length)
    batch.forEach((item, i) => checkReceipt(result.receipts[i], item))
    return { status: "recovered", digest: sha(await Bun.file("receipt").text()) }
  }
  const deadline = performance.now() + batch[0].timeoutMs
  const result = execute(arm, batch)
  const starts = batch.flatMap((_, i) => markers(`${i}.starts`))
  const leaf = markers("leaf")
  assert.equal(starts.length, batch.length)
  assert.equal(leaf.length, Number(["timeout", "cancel"].includes(batch[0].scenario)))
  await gone([...starts, ...leaf], deadline)
  assert.ok(!existsSync("late"))
  await durableCreate(".", "receipt", JSON.stringify(result))
  if (existsSync("drop")) {
    await durableCreate(".", "sealed", "ready")
    await Bun.sleep(10_000)
  }
  return { status: "recorded", digest: sha(JSON.stringify(result)) }
}

if (import.meta.main) {
  const arm = process.argv[2]
  assert.ok(arm === "bun" || arm === "go")
  console.log(JSON.stringify(await reconcile(arm)))
}
