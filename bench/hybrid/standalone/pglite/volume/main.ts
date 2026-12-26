import { mkdtempSync, readdirSync, unlinkSync } from "node:fs"
import { guard } from "./guard"

async function run(root: string, action: "write" | "read") {
  const child = Bun.spawn([process.execPath, "--no-install", "/tmp/writer.ts", action], {
    env: { PROBE_DIR: root }, stdin: "ignore", stdout: "pipe", stderr: "ignore",
  })
  const timeout = setTimeout(() => child.kill("SIGKILL"), 35_000)
  try {
    const events = await new Response(child.stdout).text()
    if (await child.exited !== 0) throw new Error("The isolated " + action + " did not complete")
    return events.trim().split("\n")
  } finally {
    clearTimeout(timeout)
  }
}

guard()
if (readdirSync("/case").length) throw new Error("Refusing a non-empty test mount")
const root = mkdtempSync("/case/probe-")
const events = await run(root, "write")
if (events.join() !== "ACK1,ENOSPC,REJECTED2_53100") throw new Error("Expected a controlled disk-full refusal")
unlinkSync(root + "/pad")
const observed = await run(root, "read")
if (observed.join() !== "PAIR1_ONLY") throw new Error("Unverified recovery")
console.log(JSON.stringify({
  status: "PASS", eligible: false, bun: Bun.version, arch: process.arch, pglite: "0.6.3",
  filesystem: "tmpfs", capacityMiB: 128, events, observed,
  decision: "Physical disk and power-loss safety remain unproven. Keep budgets and approvals on the current store.",
}))
