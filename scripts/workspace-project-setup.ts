#!/usr/bin/env bun
import { mkdir } from "node:fs/promises"
import { parseArgs } from "node:util"
import { parseWorkspaceProjectSetupProfile, workspaceProjectSetupInputs } from "../src/workspace-project-setup"
import { runDocker, type DockerRunner } from "./workspace-check-docker"
import { runProjectSetupDocker } from "./workspace-project-setup-docker"
import { projectSetupFrame, readProjectSetupGitInputs, readProjectSetupProfileFile, withProjectSetupCache } from "./workspace-project-setup-source"

const usage = `Usage:
  bun --no-env-file scripts/workspace-project-setup.ts inspect --profile PROFILE.json --source LOCAL_GIT_REPO --cache BUN_CACHE.pack
  bun --no-env-file scripts/workspace-project-setup.ts run --profile PROFILE.json --source LOCAL_GIT_REPO --cache BUN_CACHE.pack --out NEW_PRIVATE_DIR

Inspect verifies inputs only. Run authorizes one disposable offline install. Both return JSON.`

interface CLIResult { exitCode: number; stdout: string; stderr: string }

function parseProjectSetupArgs(args: string[]) {
  const [mode, ...flags] = args
  if (mode !== "inspect" && mode !== "run") throw new Error(usage)
  const { values, tokens } = parseArgs({ args: flags, tokens: true, options: {
    profile: { type: "string" }, source: { type: "string" }, cache: { type: "string" }, out: { type: "string" },
  } })
  const { profile, source, cache, out } = values
  if (!profile || !source || !cache || tokens.length !== (mode === "inspect" ? 3 : 4) || (mode === "run") !== Boolean(out)) throw new Error(usage)
  return { profile, source, cache, out }
}

export async function runWorkspaceProjectSetup(args: string[], docker: DockerRunner = runDocker): Promise<CLIResult> {
  if (args.length === 1 && args[0] === "--help") return { exitCode: 0, stdout: usage, stderr: "" }
  try {
    const options = parseProjectSetupArgs(args)
    const profile = parseWorkspaceProjectSetupProfile(await readProjectSetupProfileFile(options.profile))
    const source = await readProjectSetupGitInputs(options.source, profile.source)
    const { packages } = workspaceProjectSetupInputs(profile, source.manifest, source.lockfile)
    return await withProjectSetupCache(options.cache, profile.cache, async cache => {
      const out = options.out
      if (!out) return { exitCode: 0, stdout: JSON.stringify({ status: "inputs_verified", profile, packages, setup: "not_run" }, null, 2), stderr: "" }
      const stream = projectSetupFrame({ profile, ...source }, cache)
      await mkdir(out, { mode: 0o700 })
      const evidence = await runProjectSetupDocker({ docker, out, profile, stream, packages })
      return { exitCode: evidence.outcome === "passed" ? 0 : 2, stdout: JSON.stringify(evidence, null, 2), stderr: "" }
    })
  } catch (error) {
    return { exitCode: 1, stdout: "", stderr: error instanceof Error ? error.message : "Project setup inputs could not be verified." }
  }
}

if (import.meta.main) {
  const result = await runWorkspaceProjectSetup(process.argv.slice(2))
  if (result.stdout) console.log(result.stdout)
  if (result.stderr) console.error(result.stderr)
  process.exitCode = result.exitCode
}
