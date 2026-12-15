import { appendFile } from "node:fs/promises"
import { resolve } from "node:path"
import { cleanupResourcesFromTarget, runCleanup } from "./cleanup"
import type { CleanupReceipt } from "./receipt"
import {
  assertAppliedMigrations, loadRepoCandidate, runPreflight,
  type PreflightSnapshot, type ProductionSurface, type StagingTarget,
} from "./preflight"
import {
  StagingDeployError, readStagingDeployConfig, readStagingTeardownConfig, stagingDeployErrorCode,
  targetFromDeploy, validateStagingDeployConfig,
  type RepoRenderConfig, type StagingDeployConfig, type StagingDeployPlan, type StagingRepoState,
} from "./staging-config"
import {
  cleanLocalStagingArtifacts, createCfCleanupAdapter, listContainerAppIDs, listD1Entries,
  listR2BucketNames, listR2Objects, listWorkerNames, runStagingTeardown,
} from "./staging-cleanup"
import { isEdgeNotReady } from "./http"
import {
  GENERATED_STAGING_CONFIG_PATH, renderStagingCloudflareConfig, renderStagingSecretsFile,
  stagingDeployDir, stagingSecretsRelativePath,
} from "./staging-render"
import {
  BunStagingFileSystem, CfCliRunner, FetchStagingHttpClient, extractD1Rows, findCreatedDatabaseID,
  parseJsonOutput, runCf,
  type StagingCommandRunner, type StagingFileSystem, type StagingHttpClient,
} from "./staging-runtime"

export interface StagingDeployDeps {
  runner: StagingCommandRunner
  files: StagingFileSystem
  http: StagingHttpClient
  root: string
  sleep?: (ms: number) => Promise<void>
  healthMaxAttempts?: number
  healthDelayMs?: number
}

export interface StagingD1Identity {
  id: string
  name: string
}

export interface StagingDeploySuccess {
  ok: true
  dryRun?: boolean
  plan: StagingDeployPlan
  snapshot?: PreflightSnapshot
  target?: StagingTarget
  d1?: StagingD1Identity
  appliedMigrations?: string[]
  url?: string
}

export interface StagingDeployFailure {
  ok: false
  errorCode: string
  plan: StagingDeployPlan
  cleanup: CleanupReceipt
}

export type StagingDeployResult = StagingDeploySuccess | StagingDeployFailure

class HealthProbeError extends StagingDeployError {
  readonly retryable: boolean

  constructor(retryable: boolean) {
    super(retryable ? "health_retryable" : "health_failed")
    this.name = "HealthProbeError"
    this.retryable = retryable
  }
}

async function probeHealthEndpoint(
  http: StagingHttpClient,
  url: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  try {
    return await http.get(url, headers)
  } catch {
    throw new HealthProbeError(true)
  }
}

async function probeHealthOnce(http: StagingHttpClient, baseURL: string, operatorToken: string): Promise<void> {
  const healthURL = `${baseURL.replace(/\/$/, "")}/health`
  const health = await probeHealthEndpoint(http, healthURL, {})
  if (isEdgeNotReady(health.status, health.body)) throw new HealthProbeError(true)
  if (health.status !== 200 || health.body.trim() !== "ok") throw new HealthProbeError(false)
  const apiURL = `${baseURL.replace(/\/$/, "")}/api/health`
  const api = await probeHealthEndpoint(http, apiURL, { authorization: `Bearer ${operatorToken}` })
  if (isEdgeNotReady(api.status, api.body)) throw new HealthProbeError(true)
  if (api.status !== 200) throw new HealthProbeError(false)
  let parsed: unknown
  try {
    parsed = JSON.parse(api.body)
  } catch {
    throw new HealthProbeError(false)
  }
  if (typeof parsed !== "object" || parsed === null || (parsed as { ok?: unknown }).ok !== true) {
    throw new HealthProbeError(false)
  }
}

async function defaultSleep(ms: number): Promise<void> {
  await new Promise(resolvePromise => setTimeout(resolvePromise, ms))
}

/** Verify unauthenticated /health and operator /api/health with bounded edge retry only. */
export async function verifyStagingHealth(
  deps: StagingDeployDeps,
  baseURL: string,
  operatorToken: string,
): Promise<void> {
  const maxAttempts = Math.max(1, deps.healthMaxAttempts ?? 30)
  const delayMs = deps.healthDelayMs ?? 2_000
  const sleep = deps.sleep ?? defaultSleep
  let lastError: unknown = new HealthProbeError(true)
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await probeHealthOnce(deps.http, baseURL, operatorToken)
      return
    } catch (error) {
      lastError = error
      if (!(error instanceof HealthProbeError) || !error.retryable || attempt === maxAttempts) throw error
      await sleep(delayMs)
    }
  }
  throw lastError
}

async function queryD1Rows(runner: StagingCommandRunner, d1ID: string, sql: string): Promise<unknown[]> {
  const result = await runCf(runner, ["d1", "query", d1ID, "--sql", sql], "d1_query_failed")
  const parsed = parseJsonOutput(result)
  if (parsed === null) throw new StagingDeployError("invalid_command_output")
  return extractD1Rows(parsed)
}

function migrationName(row: unknown): string | undefined {
  if (typeof row === "string") return row
  if (typeof row !== "object" || row === null) return undefined
  const name = (row as { name?: unknown }).name
  return typeof name === "string" ? name : undefined
}

async function verifyDeployedMigrations(runner: StagingCommandRunner, d1ID: string): Promise<string[]> {
  const rows = await queryD1Rows(runner, d1ID, "SELECT name FROM d1_migrations ORDER BY name")
  const applied = rows.flatMap(row => {
    const name = migrationName(row)
    return name ? [name] : []
  })
  assertAppliedMigrations(applied)
  const foreignKeys = await queryD1Rows(runner, d1ID, "PRAGMA foreign_key_check")
  if (foreignKeys.length > 0) throw new StagingDeployError("foreign_key_check_failed")
  return applied
}

async function assertResourcesAbsent(runner: StagingCommandRunner, config: StagingDeployConfig): Promise<void> {
  if ((await listWorkerNames(runner)).includes(config.workerName)) throw new StagingDeployError("stale_resource")
  if ((await listD1Entries(runner)).some(entry => entry.name === config.d1Name)) {
    throw new StagingDeployError("stale_resource")
  }
  if ((await listR2BucketNames(runner)).includes(config.r2Bucket)) throw new StagingDeployError("stale_resource")
  if ((await listContainerAppIDs(runner, config.containerName)).length > 0) {
    throw new StagingDeployError("stale_resource")
  }
}

async function createEmptyR2Bucket(runner: StagingCommandRunner, bucketName: string): Promise<void> {
  await runCf(runner, ["r2", "buckets", "create", "--name", bucketName], "r2_create_failed")
  const objects = await listR2Objects(runner, bucketName)
  if (objects.length > 0) throw new StagingDeployError("r2_not_empty")
}

async function createMigratedD1(
  runner: StagingCommandRunner,
  config: StagingDeployConfig,
  root: string,
): Promise<StagingD1Identity> {
  const created = await runCf(runner, ["d1", "create", "--name", config.d1Name], "d1_create_failed")
  const parsed = parseJsonOutput(created)
  if (parsed === null) throw new StagingDeployError("invalid_command_output")
  const id = findCreatedDatabaseID(parsed)
  if (!id) throw new StagingDeployError("d1_id_missing")
  const migrationsDir = resolve(root, "migrations")
  await runCf(runner, ["d1", "migrations", "apply", id, "--dir", migrationsDir], "migration_apply_failed", root)
  return { id, name: config.d1Name }
}

async function sanitizedDeployPackage(files: StagingFileSystem, root: string): Promise<string> {
  const sourcePath = resolve(root, "package.json")
  if (!(await files.exists(sourcePath))) return `${JSON.stringify({ private: true }, null, 2)}\n`
  let parsed: unknown
  try {
    parsed = JSON.parse(await files.read(sourcePath))
  } catch {
    throw new StagingDeployError("invalid_package_json")
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new StagingDeployError("invalid_package_json")
  }
  const copy = { ...(parsed as Record<string, unknown>) }
  // cf deploy refuses to run in a workspace root; the deploy copy drops workspaces only.
  delete copy.workspaces
  return `${JSON.stringify(copy, null, 2)}\n`
}

async function deployStagingWorker(
  deps: StagingDeployDeps,
  config: StagingDeployConfig,
  d1: StagingD1Identity,
  repo: StagingRepoState,
): Promise<void> {
  const deployDir = resolve(deps.root, stagingDeployDir(config.runID))
  const configPath = resolve(deployDir, GENERATED_STAGING_CONFIG_PATH)
  const packagePath = resolve(deployDir, "package.json")
  if ((await deps.files.exists(configPath)) || (await deps.files.exists(packagePath))) {
    throw new StagingDeployError("generated_config_exists")
  }
  const secretsRelative = stagingSecretsRelativePath()
  const secretsPath = resolve(deployDir, secretsRelative)
  const content = renderStagingCloudflareConfig(config, d1, repo.candidate.images, repo.candidate.config)
  const packageJson = await sanitizedDeployPackage(deps.files, deps.root)
  const secrets = renderStagingSecretsFile(config)
  await deps.files.write(configPath, content, { mode: 0o644 })
  await deps.files.write(packagePath, packageJson, { mode: 0o644 })
  await deps.files.link(resolve(deps.root, "node_modules"), resolve(deployDir, "node_modules"))
  try {
    await deps.files.write(secretsPath, secrets, { mode: 0o600 })
    await runCf(deps.runner, [
      "deploy", "--secrets-file", secretsRelative, "--tag", config.runID,
      "--message", `G1 disposable staging ${config.candidateCommit}`,
    ], "deploy_failed", deployDir)
  } finally {
    await cleanLocalStagingArtifacts(deps.files, deps.root, config.runID)
  }
}

function preflightInput(config: StagingDeployConfig, repo: StagingRepoState, target: StagingTarget,
  appliedMigrations: string[]) {
  return {
    target,
    approvals: config.approvals,
    tenancyMode: config.tenancyMode,
    imageProfile: config.imageProfile,
    candidate: {
      commit: repo.candidate.commit,
      expectedCommit: config.expectedCommit,
      images: repo.candidate.images,
      profile: config.imageProfile,
      migrationsPresent: repo.candidate.migrationsPresent,
      sourceTexts: repo.candidate.sourceTexts,
    },
    appliedMigrations,
    workerConfig: {
      vars: config.workerVars,
      secretNames: config.secretNames,
      secretValues: config.secrets,
      stagingOrigin: new URL(config.url).origin,
    },
    guard: { production: repo.production, sharedAccountApproved: config.approvals.sharedAccountApproved },
  }
}

const UNCONFIRMED_CLEANUP: CleanupReceipt = {
  attempted: true, confirmed: false, workerAbsent: false, containerAppsAbsent: false,
  d1Absent: false, r2Absent: false,
}

async function cleanupAfterFailure(
  deps: StagingDeployDeps,
  config: StagingDeployConfig,
  production: ProductionSurface,
  d1ID?: string,
): Promise<CleanupReceipt> {
  const target = targetFromDeploy(config, d1ID ?? "g1q-unresolved-d1")
  const resources = cleanupResourcesFromTarget(target, config.containerName)
  const adapter = createCfCleanupAdapter(deps.runner, deps.files, deps.root, config.runID)
  try {
    return await runCleanup(adapter, target, resources, {
      production,
      sharedAccountApproved: config.approvals.sharedAccountApproved,
      containerName: config.containerName,
    })
  } catch {
    return UNCONFIRMED_CLEANUP
  }
}

/** Provision disposable staging resources, deploy the pinned candidate, and verify it. */
export async function runStagingDeploy(
  config: StagingDeployConfig,
  repo: StagingRepoState,
  deps: StagingDeployDeps,
  options: { dryRun?: boolean } = {},
): Promise<StagingDeployResult> {
  const plan = validateStagingDeployConfig(config, repo)
  if (options.dryRun) return { ok: true, dryRun: true, plan }
  let createdAny = false
  let d1: StagingD1Identity | undefined
  try {
    await assertResourcesAbsent(deps.runner, config)
    createdAny = true
    await createEmptyR2Bucket(deps.runner, config.r2Bucket)
    d1 = await createMigratedD1(deps.runner, config, deps.root)
    const applied = await verifyDeployedMigrations(deps.runner, d1.id)
    const target = targetFromDeploy(config, d1.id)
    const snapshot = runPreflight(preflightInput(config, repo, target, applied))
    await deployStagingWorker(deps, config, d1, repo)
    const confirmedMigrations = await verifyDeployedMigrations(deps.runner, d1.id)
    await verifyStagingHealth(deps, config.url, config.secrets.OPERATOR_TOKEN ?? "")
    return { ok: true, plan, snapshot, target, d1, appliedMigrations: confirmedMigrations, url: config.url }
  } catch (error) {
    await cleanLocalStagingArtifacts(deps.files, deps.root, config.runID)
    if (!createdAny) throw error
    const cleanup = await cleanupAfterFailure(deps, config, repo.production, d1?.id)
    return { ok: false, errorCode: stagingDeployErrorCode(error), plan, cleanup }
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.some(item => typeof item !== "string")) return undefined
  return value as string[]
}

function textField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === "string" ? value : undefined
}

function numberField(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key]
  return typeof value === "number" ? value : undefined
}

function renderLimitFromRecord(item: unknown): NonNullable<RepoRenderConfig["ratelimits"]>[number] | undefined {
  const limit = asRecord(item)
  const simple = asRecord(limit?.simple)
  if (!limit || !simple) return undefined
  const name = textField(limit, "name")
  const namespaceID = textField(limit, "namespace_id")
  const max = numberField(simple, "limit")
  const period = numberField(simple, "period")
  if (!name || !namespaceID || max === undefined || period === undefined) return undefined
  return { name, namespaceID, limit: max, period }
}

function renderRatelimits(record: Record<string, unknown> | undefined): RepoRenderConfig["ratelimits"] {
  if (!Array.isArray(record?.ratelimits)) return []
  return record.ratelimits.flatMap(item => {
    const limit = renderLimitFromRecord(item)
    return limit ? [limit] : []
  })
}

function renderConfigFromRepo(raw: unknown): RepoRenderConfig {
  const record = asRecord(raw)
  const crons = stringArray(asRecord(record?.triggers)?.crons)
  const ratelimits = renderRatelimits(record)
  const config: RepoRenderConfig = {}
  const compatibilityDate = record ? textField(record, "compatibility_date") : undefined
  const flags = record ? stringArray(record.compatibility_flags) : undefined
  if (compatibilityDate) config.compatibilityDate = compatibilityDate
  if (flags) config.compatibilityFlags = flags
  if (crons) config.crons = crons
  if (ratelimits && ratelimits.length > 0) config.ratelimits = ratelimits
  return config
}

export function repoStateFromLoaded(repo: Awaited<ReturnType<typeof loadRepoCandidate>>): StagingRepoState {
  return {
    production: repo.production,
    candidate: {
      commit: repo.commit,
      images: repo.images,
      migrationsPresent: repo.migrations,
      sourceTexts: repo.sourceTexts,
      config: renderConfigFromRepo(repo.config),
    },
  }
}

export function defaultStagingDeps(root: string): StagingDeployDeps {
  return {
    runner: new CfCliRunner(),
    files: new BunStagingFileSystem(),
    http: new FetchStagingHttpClient(),
    root,
  }
}

function deployOutput(result: StagingDeploySuccess): Record<string, unknown> {
  return {
    ok: true,
    mode: "deploy",
    dryRun: false,
    runID: result.plan.runID,
    candidate: result.plan.candidate,
    workerName: result.target?.workerName,
    d1: result.d1,
    url: result.url,
    appliedMigrations: result.appliedMigrations,
    cleanupPending: true,
  }
}

async function registerGitHubEnv(result: StagingDeploySuccess, config: StagingDeployConfig): Promise<void> {
  const path = process.env.GITHUB_ENV
  if (!path || !result.target || !result.appliedMigrations) return
  const lines = [
    `G1_STAGING_D1_ID=${result.target.d1DatabaseID}`,
    `G1_STAGING_D1_NAME=${config.d1Name}`,
    `G1_STAGING_R2_BUCKET=${config.r2Bucket}`,
    `G1_STAGING_WORKER_NAME=${config.workerName}`,
    `G1_STAGING_CONTAINER_NAME=${config.containerName}`,
    `G1_STAGING_ACCOUNT_ID=${config.accountID}`,
    `G1_STAGING_URL=${config.url}`,
    `G1_APPLIED_MIGRATIONS=${result.appliedMigrations.join(",")}`,
  ]
  await appendFile(path, `${lines.join("\n")}\n`, "utf8")
}

async function deployCli(root: string, dryRun: boolean): Promise<void> {
  const repo = await loadRepoCandidate(root)
  const config = readStagingDeployConfig(process.env)
  const state = repoStateFromLoaded(repo)
  if (dryRun) {
    const plan = validateStagingDeployConfig(config, state)
    console.log(JSON.stringify({ ok: true, mode: "deploy", dryRun: true, plan }))
    return
  }
  const result = await runStagingDeploy(config, state, defaultStagingDeps(root))
  if (!result.ok) {
    console.log(JSON.stringify({ ok: false, mode: "deploy", error: { code: result.errorCode }, cleanup: result.cleanup }))
    process.exitCode = 1
    return
  }
  await registerGitHubEnv(result, config)
  console.log(JSON.stringify(deployOutput(result)))
}

async function teardownCli(root: string, dryRun: boolean): Promise<void> {
  const repo = await loadRepoCandidate(root)
  const config = readStagingTeardownConfig(process.env)
  const deps = defaultStagingDeps(root)
  const result = await runStagingTeardown({
    config,
    production: repo.production,
    runner: deps.runner,
    files: deps.files,
    root,
    dryRun,
  })
  console.log(JSON.stringify({
    ok: result.ok,
    mode: "teardown",
    dryRun: result.dryRun ?? false,
    target: { runID: result.target.runID, workerName: result.target.workerName, d1Name: result.target.d1DatabaseName, r2BucketName: result.target.r2BucketName },
    ...(result.cleanup ? { cleanup: result.cleanup } : {}),
  }))
  if (!result.ok && !dryRun) process.exitCode = 1
}

async function main(): Promise<void> {
  try {
    const root = resolve(import.meta.dir, "../..")
    const args = process.argv.slice(2)
    const dryRun = args.includes("--dry-run")
    if (args.includes("--teardown") || args.includes("--cleanup")) {
      await teardownCli(root, dryRun)
    } else {
      await deployCli(root, dryRun)
    }
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: { code: stagingDeployErrorCode(error) } }))
    process.exitCode = 1
  }
}

if (import.meta.main) await main()
