import { join } from "node:path"
import { verifiedWitness } from "./objective-proof"
export { handoff, offlineManifest, verifiedWitness, type Witness } from "./objective-proof"

export async function runLocalWorker(scratch: string) {
  const root = join(import.meta.dir, "../..")
  const output = join(scratch, "receipts.json")
  const executable = Bun.which("node")
  if (!executable) throw new Error("Node.js is required for the local Workers harness.")
  const child = Bun.spawn([
    executable, "node_modules/vitest/vitest.mjs", "run", "test/objective-pilot.test.ts", "--reporter=json", "--outputFile=" + output,
  ], {
    cwd: root, stdin: "ignore", stdout: "ignore", stderr: "ignore",
    env: { PATH: process.env.PATH, HOME: scratch, CI: "1", WRANGLER_SEND_METRICS: "false", CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false" },
    signal: AbortSignal.timeout(180_000),
  })
  if (await child.exited !== 0) throw new Error("Local Worker checks failed. Run vitest run test/objective-pilot.test.ts for diagnostics.")
  return readEvidence(output)
}

export async function readEvidence(output: string) {
  const report = await Bun.file(output).json()
  const suite = report.testResults[0]
  const test = suite?.assertionResults[0]
  if (report.success !== true || report.numPassedTests !== 1 || suite?.status !== "passed" || test?.status !== "passed") {
    throw new Error("No passing Worker witness.")
  }
  return verifiedWitness(test.meta.pilotEvidence)
}
