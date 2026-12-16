#!/usr/bin/env bun
/**
 * Emit the PORT-5b.2 count-transform receipt for #479. The receipt is local,
 * synthetic and redacted: no model, network, hosted service or publication.
 */
import { spawnSync } from "node:child_process"
import { pythonAvailable, runCountTransform } from "./count-transform"

if (!pythonAvailable()) {
  console.error("python3 is required for the isolated job leg")
  process.exit(2)
}
const revision = spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim()
const evidence = await runCountTransform()
console.log(JSON.stringify({
  ...evidence,
  revision,
  command: "bun bench/hybrid/compat/run.ts",
}, null, 2))
