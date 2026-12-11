#!/usr/bin/env bun
import { lstat, mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { WORKSPACE_OFFLINE_SETUP_BUN_VERSION } from "../src/workspace-offline-setup"
import { type WorkspaceProjectSetupCache, type WorkspaceProjectSetupInput, type WorkspaceProjectSetupProfile, workspaceProjectSetupInputs } from "../src/workspace-project-setup"
import { prepareRatchetProjectCache, RatchetCachePreparationError, RATCHET_SETUP_EXPECTED_PACKAGE_COUNT, RATCHET_SETUP_REGISTRY, RATCHET_SETUP_SOURCE } from "./prepare-ratchet-project-cache"
import { durableCreate } from "./workspace-check-docker"
import type { ProjectSetupEvidence } from "./workspace-project-setup-docker"
import { readProjectSetupGitInputs, verifyProjectSetupWorktree } from "./workspace-project-setup-source"
import { runWorkspaceProjectSetup } from "./workspace-project-setup"

interface Options { source: string; imageID: string; out: string }
type Packages = WorkspaceProjectSetupInput["packages"]
type Stage = "prepare_cache" | "inspect_inputs" | "refuse_invalid_cache" | "offline_install" | "verify_install" | "complete" | "cleanup_builder"
type Outcome = "blocked" | "failed" | "passed"
type QualificationState = {
  stage: Stage; cache: WorkspaceProjectSetupCache | null; checkerOutcome: ProjectSetupEvidence["outcome"] | null
  installed: Packages; controlsVerified: boolean
  checkerFailureStage?: ProjectSetupEvidence["checkerFailureStage"]
  checkerUnverifiedPackage?: string
}

function checker(imageID: string): WorkspaceProjectSetupProfile["checker"] {
  if (!/^sha256:[a-f0-9]{64}$/.test(imageID)) throw new Error("Supply the owned checker image ID as PROJECT_SETUP_IMAGE_ID.")
  return { imageID, platform: "linux/amd64", bunVersion: WORKSPACE_OFFLINE_SETUP_BUN_VERSION }
}

function requirePackagePlan(packages: Packages): void {
  if (packages.length !== RATCHET_SETUP_EXPECTED_PACKAGE_COUNT) throw new Error("The pinned Linux package inventory did not match the qualification target.")
}

export function verifyRatchetSetupInspection(value: unknown, profile: WorkspaceProjectSetupProfile, packages: Packages): void {
  requirePackagePlan(packages)
  if (!isDeepStrictEqual(value, { status: "inputs_verified", profile, packages, setup: "not_run" })) throw new Error("The sealed cache inspection did not match the qualification target.")
}

export function verifyRatchetSetupEvidence(evidence: ProjectSetupEvidence, profile: WorkspaceProjectSetupProfile, packages: Packages): void {
  requirePackagePlan(packages)
  if (evidence.outcome !== "passed" || evidence.exitCode !== 0 || evidence.cleanupConfirmed !== true) throw new Error("The disposable checker did not complete successfully with confirmed cleanup.")
  if (evidence.schemaVersion !== 1 || evidence.provenance !== "local_operator" || evidence.network !== "disabled" || evidence.lifecycleHooks !== "disabled") {
    throw new Error("The checker receipt did not match the qualification policy.")
  }
  if (!isDeepStrictEqual(evidence.profile, profile) || !isDeepStrictEqual(evidence.packages, packages)) throw new Error("The checker receipt did not match the pinned source and installed packages.")
}

async function assertRefusedCache(flags: string[], out: string, reason: string) {
  let startedDocker = false
  const refusal = await runWorkspaceProjectSetup(["run", ...flags, "--out", out], async () => {
    startedDocker = true
    throw new Error("Docker must not receive invalid cache inputs.")
  })
  if (startedDocker || refusal.exitCode !== 1 || refusal.stdout || !refusal.stderr.includes(reason)) throw new Error("An invalid cache was not refused before execution.")
  try { await lstat(out) } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return
    throw error
  }
  throw new Error("An invalid cache unexpectedly created an evidence directory.")
}

async function verifyCacheRefusals(directory: string, bytes: number, flags: (path: string) => string[]) {
  const output = join(directory, "invalid-cache-evidence")
  await assertRefusedCache(flags(join(directory, "missing-cache.pack")), output, "ENOENT")
  const invalid = join(directory, "invalid-cache.pack"), file = await open(invalid, "wx", 0o600)
  try { await file.truncate(bytes) } finally { await file.close() }
  await assertRefusedCache(flags(invalid), output, "pinned SHA-256")
}

interface QualificationContext { options: Options; checker: WorkspaceProjectSetupProfile["checker"]; directory: string; state: QualificationState }

async function runQualification(input: QualificationContext): Promise<void> {
  const { options, directory, state } = input
  await verifyProjectSetupWorktree(options.source, RATCHET_SETUP_SOURCE)
  const prepared = await prepareRatchetProjectCache(options.source, directory)
  const { artifact, cache, packages } = prepared
  const profile: WorkspaceProjectSetupProfile = { schemaVersion: 1, source: RATCHET_SETUP_SOURCE, checker: input.checker, registry: RATCHET_SETUP_REGISTRY, cache }
  state.cache = cache
  state.stage = "inspect_inputs"
  const profilePath = join(directory, "sealed-profile.json")
  await writeFile(profilePath, JSON.stringify(profile) + "\n", { flag: "wx", mode: 0o600 })
  const flags = (path: string) => ["--profile", profilePath, "--source", options.source, "--cache", path]
  const inspection = await runWorkspaceProjectSetup(["inspect", ...flags(artifact)])
  if (inspection.exitCode !== 0) throw new Error("The sealed cache did not pass input inspection.")
  verifyRatchetSetupInspection(JSON.parse(inspection.stdout), profile, packages)
  state.stage = "refuse_invalid_cache"
  await verifyCacheRefusals(directory, cache.bytes, flags)
  state.controlsVerified = true

  state.stage = "offline_install"
  const run = await runWorkspaceProjectSetup(["run", ...flags(artifact), "--out", join(options.out, "checker")])
  const evidence = run.stdout ? JSON.parse(run.stdout) as ProjectSetupEvidence : undefined
  state.checkerOutcome = evidence?.outcome ?? null
  state.checkerFailureStage = evidence?.checkerFailureStage
  state.checkerUnverifiedPackage = evidence?.unverifiedPackage
  if (run.exitCode !== 0 || !evidence) throw new Error("The disposable checker returned a non-pass result.")

  state.stage = "verify_install"
  verifyRatchetSetupEvidence(evidence, profile, packages)
  const committed = await readProjectSetupGitInputs(options.source, RATCHET_SETUP_SOURCE)
  if (!isDeepStrictEqual(workspaceProjectSetupInputs(profile, committed.manifest, committed.lockfile).packages, packages)) {
    throw new Error("The source no longer matched the qualification inputs after the checker finished.")
  }
  await verifyProjectSetupWorktree(options.source, RATCHET_SETUP_SOURCE)
  state.installed = evidence.packages
  state.stage = "complete"
}

function failureOutcome(stage: Stage): Outcome {
  return stage === "prepare_cache" || stage === "inspect_inputs" || stage === "refuse_invalid_cache" ? "blocked" : "failed"
}

const failureDetail: Record<Exclude<Stage, "complete">, string> = {
  prepare_cache: "The pinned project did not yield a sealed Bun cache.",
  inspect_inputs: "The sealed cache did not pass input inspection.",
  refuse_invalid_cache: "The missing or wrong-digest cache handling did not reject before execution.",
  offline_install: "The disposable checker returned a non-pass result. See checker evidence when available.",
  verify_install: "The checker receipt or the final source verification did not match the qualification target.",
  cleanup_builder: "The temporary cache workspace could not be removed.",
}

async function removePreparation(directory: string | undefined): Promise<boolean> {
  if (!directory) return true
  try { await rm(directory, { recursive: true, force: true }); return true }
  catch { return false }
}

async function qualifyRatchetSetup(options: Options) {
  const pinnedChecker = checker(options.imageID)
  const startedAt = Date.now()
  await mkdir(options.out, { mode: 0o700 })
  const state: QualificationState = { stage: "prepare_cache", cache: null, checkerOutcome: null, installed: [], controlsVerified: false }
  let directory: string | undefined
  let outcome: Outcome
  let builderFailureStage: RatchetCachePreparationError["stage"] | undefined
  let builderUnverifiedPackage: string | undefined
  try {
    directory = await mkdtemp(join(tmpdir(), "aboiteau-ratchet-setup-"))
    await runQualification({ options, checker: pinnedChecker, directory, state })
    outcome = "passed"
  } catch (error) {
    outcome = failureOutcome(state.stage)
    if (error instanceof RatchetCachePreparationError) {
      builderFailureStage = error.stage
      builderUnverifiedPackage = error.packageName
    }
  }
  const builderCleanupConfirmed = await removePreparation(directory)
  if (!builderCleanupConfirmed) { outcome = "failed"; state.stage = "cleanup_builder" }
  const result = {
    schemaVersion: 1, provenance: "pinned_public_project", outcome, stage: state.stage,
    source: RATCHET_SETUP_SOURCE, checker: pinnedChecker, registry: RATCHET_SETUP_REGISTRY,
    builderRuntime: { platform: process.platform, architecture: process.arch, bunVersion: Bun.version },
    builderIntegrityPolicy: "bun_frozen_sha512", builderCleanupConfirmed, cache: state.cache, checkerOutcome: state.checkerOutcome,
    cacheRefusalChecks: state.controlsVerified ? "passed" : "unverified",
    expectedPackageCount: RATCHET_SETUP_EXPECTED_PACKAGE_COUNT, verifiedPackageCount: state.installed.length, packages: state.installed,
    sourceReadback: state.installed.length ? "matched_before_and_after" : "unverified",
    startedAt, finishedAt: Date.now(),
    ...(state.stage === "complete" ? {} : { detail: failureDetail[state.stage] }),
    builderFailureStage, builderUnverifiedPackage,
    checkerFailureStage: state.checkerFailureStage, checkerUnverifiedPackage: state.checkerUnverifiedPackage,
  }
  await durableCreate(options.out, join(options.out, "qualification.json"), JSON.stringify(result, null, 2) + "\n")
  return result
}

if (import.meta.main) {
  const { RATCHET_SOURCE, PROJECT_SETUP_IMAGE_ID, RATCHET_EVIDENCE_OUT } = process.env
  if (!RATCHET_SOURCE || !PROJECT_SETUP_IMAGE_ID || !RATCHET_EVIDENCE_OUT) {
    console.error("Set RATCHET_SOURCE, PROJECT_SETUP_IMAGE_ID and RATCHET_EVIDENCE_OUT for the pinned RatchetStrap qualification.")
    process.exitCode = 1
  } else {
    try {
      const result = await qualifyRatchetSetup({ source: RATCHET_SOURCE, imageID: PROJECT_SETUP_IMAGE_ID, out: RATCHET_EVIDENCE_OUT })
      console.log(JSON.stringify(result))
      process.exitCode = result.outcome === "passed" ? 0 : 1
    } catch {
      console.error("RatchetStrap qualification could not create its private evidence. Use the pinned checker image ID and a new output directory.")
      process.exitCode = 1
    }
  }
}
