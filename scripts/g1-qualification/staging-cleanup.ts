import { resolve } from "node:path"
import { cleanupResourcesFromTarget, runCleanup, type CleanupAdapter } from "./cleanup"
import type { CleanupReceipt } from "./receipt"
import { assertStagingDeployGuard, type StagingTeardownConfig } from "./staging-config"
import { assertStagingGuard, type ProductionSurface, type StagingTarget } from "./preflight"
import {
  GENERATED_STAGING_CONFIG_MARKER, GENERATED_STAGING_CONFIG_PATH, STAGING_ARTIFACT_DIR,
  stagingDeployDir,
} from "./staging-render"
import {
  extractContainerApps, extractD1Entries, extractItems, extractNames, parseJsonOutput, runCf,
  type CommandResult, type StagingCommandRunner, type StagingFileSystem,
} from "./staging-runtime"
import { StagingDeployError } from "./staging-config"

export interface StagingTeardownInput {
  config: StagingTeardownConfig
  production: ProductionSurface
  runner: StagingCommandRunner
  files: StagingFileSystem
  root: string
  dryRun?: boolean
}

export interface StagingTeardownResult {
  ok: boolean
  dryRun?: boolean
  target: StagingTarget
  cleanup?: CleanupReceipt
}

function requireJson(result: CommandResult, errorCode: string): unknown {
  const parsed = parseJsonOutput(result)
  if (parsed === null) throw new StagingDeployError(errorCode)
  return parsed
}

export async function listContainerAppIDs(runner: StagingCommandRunner, containerName: string): Promise<string[]> {
  const result = await runCf(runner, ["containers", "applications", "list", "--name", containerName], "container_list_failed")
  const parsed = requireJson(result, "container_list_failed")
  return extractContainerApps(parsed, containerName).map(app => app.id)
}

export async function listD1Entries(runner: StagingCommandRunner): Promise<Array<{ id: string; name: string }>> {
  const result = await runCf(runner, ["d1", "list"], "d1_list_failed")
  return extractD1Entries(requireJson(result, "d1_list_failed"))
}

export async function listR2BucketNames(runner: StagingCommandRunner): Promise<string[]> {
  const result = await runCf(runner, ["r2", "buckets", "list"], "r2_list_failed")
  return extractNames(requireJson(result, "r2_list_failed"), ["name", "id"])
}

export async function listWorkerNames(runner: StagingCommandRunner): Promise<string[]> {
  const result = await runCf(runner, ["workers", "list"], "worker_list_failed")
  return extractNames(requireJson(result, "worker_list_failed"), ["name", "id"])
}

export async function listR2Objects(runner: StagingCommandRunner, bucketName: string): Promise<unknown[]> {
  const result = await runCf(runner, ["r2", "objects", "list", "--bucket-name", bucketName], "r2_objects_list_failed")
  const parsed = requireJson(result, "r2_objects_list_failed")
  return extractItems(parsed)
}

const DELETABLE_STAGING_OBJECT_PREFIXES = ["workspaces/", "tenants/"] as const

function r2ObjectKey(item: unknown): string | undefined {
  if (typeof item === "string") return item
  if (typeof item !== "object" || item === null || Array.isArray(item)) return undefined
  const record = item as { key?: unknown; name?: unknown }
  return typeof record.key === "string" ? record.key : typeof record.name === "string" ? record.name : undefined
}

async function deleteAll(runner: StagingCommandRunner, argsPrefix: string[], ids: string[], errorCode: string): Promise<void> {
  let failed = false
  for (const id of ids) {
    try {
      await runCf(runner, [...argsPrefix, id, "--force"], errorCode)
    } catch {
      failed = true
    }
  }
  if (failed) throw new StagingDeployError(errorCode)
}

async function removeLegacyRootConfig(files: StagingFileSystem, root: string): Promise<void> {
  const configPath = resolve(root, GENERATED_STAGING_CONFIG_PATH)
  if (!(await files.exists(configPath))) return
  const content = await files.read(configPath)
  if (content.startsWith(GENERATED_STAGING_CONFIG_MARKER)) await files.remove(configPath)
}

async function removeDeployDirArtifacts(files: StagingFileSystem, root: string, runID: string): Promise<void> {
  const runDir = resolve(root, STAGING_ARTIFACT_DIR, runID)
  const deployDir = resolve(root, stagingDeployDir(runID))
  const configPath = resolve(deployDir, GENERATED_STAGING_CONFIG_PATH)
  const packagePath = resolve(deployDir, "package.json")
  const hasConfig = await files.exists(configPath)
  const hasPackage = await files.exists(packagePath)
  if (!hasConfig && !hasPackage) {
    await files.removeDir(runDir)
    return
  }
  if (!hasConfig) return
  const content = await files.read(configPath)
  if (!content.startsWith(GENERATED_STAGING_CONFIG_MARKER)) return
  await files.remove(configPath)
  if (hasPackage) await files.remove(packagePath)
  await files.removeDir(runDir)
}

export async function cleanLocalStagingArtifacts(
  files: StagingFileSystem,
  root: string,
  runID: string,
): Promise<void> {
  // Best-effort local cleanup; preserve unrecognized files and verify remote absence separately.
  await removeLegacyRootConfig(files, root).catch(() => undefined)
  await removeDeployDirArtifacts(files, root, runID).catch(() => undefined)
}

/** cf-backed cleanup adapter that invokes the existing cleanup module's deletion/absence contract. */
export function createCfCleanupAdapter(
  runner: StagingCommandRunner,
  files: StagingFileSystem,
  root: string,
  runID: string,
): CleanupAdapter {
  return {
    async deleteWorker(workerName: string): Promise<void> {
      await runCf(runner, ["workers", "delete", workerName, "--force"], "worker_delete_failed")
    },
    async deleteContainerApps(containerName: string): Promise<void> {
      const ids = await listContainerAppIDs(runner, containerName)
      await deleteAll(runner, ["containers", "applications", "delete"], ids, "container_delete_failed")
    },
    async listContainerApps(containerName: string): Promise<string[]> {
      return listContainerAppIDs(runner, containerName)
    },
    async deleteD1(databaseName: string): Promise<void> {
      const entries = await listD1Entries(runner)
      const ids = entries.filter(entry => entry.name === databaseName).map(entry => entry.id)
      await deleteAll(runner, ["d1", "delete"], ids, "d1_delete_failed")
    },
    async deleteR2Bucket(bucketName: string): Promise<void> {
      const objects = await listR2Objects(runner, bucketName)
      const keys = objects.map(r2ObjectKey)
      const allOwned = keys.every(key => key !== undefined &&
        DELETABLE_STAGING_OBJECT_PREFIXES.some(prefix => key.startsWith(prefix)))
      if (!allOwned) throw new StagingDeployError("r2_not_empty")
      for (const key of keys) {
        await runCf(runner, ["r2", "objects", "delete", key ?? "", "--bucket-name", bucketName, "--force"], "r2_delete_failed")
      }
      await runCf(runner, ["r2", "buckets", "delete", bucketName, "--force"], "r2_delete_failed")
    },
    async workerExists(workerName: string): Promise<boolean> {
      return (await listWorkerNames(runner)).includes(workerName)
    },
    async d1Exists(databaseName: string): Promise<boolean> {
      return (await listD1Entries(runner)).some(entry => entry.name === databaseName)
    },
    async r2Exists(bucketName: string): Promise<boolean> {
      return (await listR2BucketNames(runner)).includes(bucketName)
    },
    async removeLocalSecrets(): Promise<void> {
      await cleanLocalStagingArtifacts(files, root, runID)
    },
  }
}

function teardownTarget(config: StagingTeardownConfig, d1ID: string): StagingTarget {
  return {
    url: config.url,
    workerName: config.workerName,
    accountID: config.accountID,
    d1DatabaseID: d1ID,
    d1DatabaseName: config.d1Name,
    r2BucketName: config.r2Bucket,
    runID: config.runID,
    durableObjectIDs: [],
  }
}

async function resolveTeardownD1ID(config: StagingTeardownConfig, runner: StagingCommandRunner): Promise<string> {
  if (config.d1ID) return config.d1ID
  try {
    const entries = await listD1Entries(runner)
    return entries.find(entry => entry.name === config.d1Name)?.id ?? "g1q-unresolved-d1"
  } catch {
    return "g1q-unresolved-d1"
  }
}

/** Guarded teardown: production values are refused before any command; uses existing runCleanup. */
export async function runStagingTeardown(input: StagingTeardownInput): Promise<StagingTeardownResult> {
  const { config, production, runner, files, root } = input
  const guardShape = { ...config, approvals: { sharedAccountApproved: config.sharedAccountApproved } }
  assertStagingDeployGuard(guardShape, production)
  const provisionalTarget = teardownTarget(config, config.d1ID ?? "g1q-unresolved-d1")
  assertStagingGuard(provisionalTarget, { production, sharedAccountApproved: config.sharedAccountApproved })
  if (input.dryRun) {
    return { ok: true, dryRun: true, target: provisionalTarget }
  }
  const d1ID = await resolveTeardownD1ID(config, runner)
  const target = teardownTarget(config, d1ID)
  const resources = cleanupResourcesFromTarget(target, config.containerName)
  const adapter = createCfCleanupAdapter(runner, files, root, config.runID)
  try {
    const cleanup = await runCleanup(adapter, target, resources, {
      production,
      sharedAccountApproved: config.sharedAccountApproved,
      containerName: config.containerName,
    })
    return { ok: cleanup.confirmed, target, cleanup }
  } finally {
    await cleanLocalStagingArtifacts(files, root, config.runID)
  }
}
