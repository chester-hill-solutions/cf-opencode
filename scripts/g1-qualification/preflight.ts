import { readdir } from "node:fs/promises"
import { resolve } from "node:path"
import { QUALIFICATION_ARTIFACT } from "../native-storage-qualification/artifact"

export const REQUIRED_MIGRATIONS = [
  "0001_tenancy.sql",
  "0002_auth_identity.sql",
  "0003_work_run_transfers.sql",
  "0004_api_keys.sql",
  "0005_tenancy_quota.sql",
  "0006_quota_integration.sql",
] as const

export const CANDIDATE_SOURCES = {
  "src/quota-limits-route.ts": ["limitsRoute", "quota_unavailable"],
  "src/tenancy-quota.ts": ["acquireQuotaLease", "renewQuotaLease"],
  "src/api-key-http.ts": ["withUsageLimits", "usageRoute"],
  "src/index.ts": ["limitsApiRoute", "operatorLeasesRoute"],
  "src/conversation/quota.ts": ["preflightQuotaAdmission", "stopLeaseForQuota"],
} as const

export type PreflightErrorCode =
  | "production_host" | "production_resource" | "production_worker" | "production_account"
  | "shared_account_unapproved" | "run_scoped_name_required" | "invalid_target"
  | "missing_env" | "invalid_env" | "approval_required" | "invalid_commit"
  | "invalid_image" | "frozen_metadata_image" | "missing_migration" | "candidate_not_ready"
  | "invalid_worker_config" | "legacy_secret_present"

export class PreflightError extends Error {
  readonly code: PreflightErrorCode

  constructor(code: PreflightErrorCode) {
    super(code)
    this.name = "PreflightError"
    this.code = code
  }
}

export interface CandidateImages {
  base: string
  evented: string
}

export interface ProductionSurface {
  workerName: string
  accountID: string
  host: string
  appOrigin: string
  d1DatabaseID: string
  d1DatabaseName: string
  r2BucketName: string
  containerRegistryPrefix?: string
  doIDs?: string[]
}

export const DEFAULT_PRODUCTION_SURFACE: ProductionSurface = {
  workerName: "cf-opencode",
  accountID: "ad5ec479b9a421faa2ed06c3d1c2b23a",
  host: "cf-opencode.chester-hill-solutions.workers.dev",
  appOrigin: "https://cf-opencode.chester-hill-solutions.workers.dev",
  d1DatabaseID: "7023d3e6-4a0d-4329-9bf9-c406f8d84fd2",
  d1DatabaseName: "cf-opencode-tenancy",
  r2BucketName: "cf-opencode-checkpoints",
  containerRegistryPrefix: "registry.cloudflare.com/ad5ec479b9a421faa2ed06c3d1c2b23a/cf-opencode-conversation",
}

export interface StagingTarget {
  url: string
  workerName: string
  accountID: string
  d1DatabaseID: string
  d1DatabaseName: string
  r2BucketName: string
  runID: string
  durableObjectIDs?: string[]
}

export interface StagingGuardOptions {
  production?: ProductionSurface
  sharedAccountApproved?: boolean
}

const RUN_ID_PATTERN = /^g1q-[a-z0-9][a-z0-9-]{5,40}$/
const SHA256_DIGEST = /@sha256:[0-9a-f]{64}$/
const COMMIT_PATTERN = /^[0-9a-f]{40}$/

function productionIDs(surface: ProductionSurface): Set<string> {
  return new Set([
    surface.workerName, surface.accountID, surface.host, surface.appOrigin,
    surface.d1DatabaseID, surface.d1DatabaseName, surface.r2BucketName,
    ...(surface.doIDs ?? []),
  ].filter(value => value.length > 0))
}

function assertNotProductionValue(value: string, surface: ProductionSurface, code: PreflightErrorCode): void {
  if (productionIDs(surface).has(value)) throw new PreflightError(code)
}

function assertHostGuard(target: StagingTarget, surface: ProductionSurface): void {
  let parsed: URL
  try {
    parsed = new URL(target.url)
  } catch {
    throw new PreflightError("invalid_target")
  }
  if (parsed.protocol !== "https:") throw new PreflightError("invalid_target")
  if (/\.workers\.dev$/i.test(surface.host) && parsed.hostname === surface.host) {
    throw new PreflightError("production_host")
  }
  if (parsed.hostname === surface.host || target.url === surface.appOrigin ||
    target.url.includes("cf-opencode.chester-hill-solutions.workers.dev")) {
    throw new PreflightError("production_host")
  }
  if (target.workerName === surface.workerName) throw new PreflightError("production_worker")
}

function assertResourceGuards(target: StagingTarget, surface: ProductionSurface, options: StagingGuardOptions): void {
  if (target.accountID === surface.accountID) {
    if (!options.sharedAccountApproved) throw new PreflightError("production_account")
  }
  assertNotProductionValue(target.d1DatabaseID, surface, "production_resource")
  assertNotProductionValue(target.d1DatabaseName, surface, "production_resource")
  assertNotProductionValue(target.r2BucketName, surface, "production_resource")
  for (const id of target.durableObjectIDs ?? []) {
    assertNotProductionValue(id, surface, "production_resource")
    if (id.includes(surface.accountID)) throw new PreflightError("production_resource")
  }
  const prefix = surface.containerRegistryPrefix
  if (prefix && target.durableObjectIDs?.some(id => id.startsWith(prefix))) {
    throw new PreflightError("production_resource")
  }
}

function assertRunScopedNames(target: StagingTarget): void {
  if (!RUN_ID_PATTERN.test(target.runID)) throw new PreflightError("run_scoped_name_required")
  if (!target.workerName.startsWith("g1q-") || !target.workerName.includes(target.runID)) {
    throw new PreflightError("run_scoped_name_required")
  }
  if (!target.d1DatabaseName.includes(target.runID) || !target.r2BucketName.includes(target.runID)) {
    throw new PreflightError("run_scoped_name_required")
  }
}

/** Offline staging-vs-production guard. Refuses production URL/account/resource/DO ids. */
export function assertStagingGuard(target: StagingTarget, options: StagingGuardOptions = {}): void {
  const surface = options.production ?? DEFAULT_PRODUCTION_SURFACE
  if (!target.workerName || !target.accountID || !target.d1DatabaseID || !target.d1DatabaseName || !target.r2BucketName) {
    throw new PreflightError("invalid_target")
  }
  assertHostGuard(target, surface)
  assertResourceGuards(target, surface, options)
  assertRunScopedNames(target)
}

export interface CandidateReadinessInput {
  commit: string
  expectedCommit: string
  images: CandidateImages
  migrationsPresent: readonly string[]
  sourceTexts: Record<string, string>
}

function assertCandidateImages(images: CandidateImages): void {
  for (const image of [images.base, images.evented]) {
    if (!SHA256_DIGEST.test(image)) throw new PreflightError("invalid_image")
    if (image === QUALIFICATION_ARTIFACT.image) throw new PreflightError("frozen_metadata_image")
  }
}

function assertCandidateSources(sourceTexts: Record<string, string>): void {
  for (const [file, markers] of Object.entries(CANDIDATE_SOURCES)) {
    const text = sourceTexts[file]
    if (typeof text !== "string" || markers.some(marker => !text.includes(marker))) {
      throw new PreflightError("candidate_not_ready")
    }
  }
}

export function assertCandidateReadiness(input: CandidateReadinessInput): void {
  if (!COMMIT_PATTERN.test(input.commit) || input.commit !== input.expectedCommit) {
    throw new PreflightError("invalid_commit")
  }
  assertCandidateImages(input.images)
  for (const migration of REQUIRED_MIGRATIONS) {
    if (!input.migrationsPresent.includes(migration)) throw new PreflightError("missing_migration")
  }
  assertCandidateSources(input.sourceTexts)
}

export interface ApprovalFlags {
  confirm: string
  billing: string
  security: string
  approvalRef: string
  maxContainers: number
  maxContainerMinutes: number
  providerSpendCapUSD: number
}

export interface RequiredEnvironment {
  target: StagingTarget
  approvals: ApprovalFlags
  tenancyMode: string
  imageProfile: string
  operatorToken: string
  candidateCommit: string
  expectedCommit: string
}

function textEnv(env: Record<string, string | undefined>, name: string): string {
  const value = env[name]
  if (typeof value !== "string" || value.trim().length === 0) throw new PreflightError("missing_env")
  return value.trim()
}

function boundedInteger(env: Record<string, string | undefined>, name: string, max: number): number {
  const value = Number(textEnv(env, name))
  if (!Number.isSafeInteger(value) || value < 0 || value > max) throw new PreflightError("invalid_env")
  return value
}

function boundedMoney(env: Record<string, string | undefined>, name: string, max: number): number {
  const value = Number(textEnv(env, name))
  if (!Number.isFinite(value) || value < 0 || value > max) throw new PreflightError("invalid_env")
  return value
}

function parseStagingTarget(env: Record<string, string | undefined>): StagingTarget {
  const durableObjectIDs = (env.G1_STAGING_DO_IDS ?? "").split(",").map(value => value.trim()).filter(Boolean)
  return {
    url: textEnv(env, "G1_STAGING_URL"),
    workerName: textEnv(env, "G1_STAGING_WORKER_NAME"),
    accountID: textEnv(env, "G1_STAGING_ACCOUNT_ID"),
    d1DatabaseID: textEnv(env, "G1_STAGING_D1_ID"),
    d1DatabaseName: textEnv(env, "G1_STAGING_D1_NAME"),
    r2BucketName: textEnv(env, "G1_STAGING_R2_BUCKET"),
    runID: textEnv(env, "G1_RUN_ID"),
    durableObjectIDs,
  }
}

function parseApprovals(env: Record<string, string | undefined>): ApprovalFlags {
  const confirm = textEnv(env, "G1_APPROVAL_CONFIRM")
  const billing = textEnv(env, "G1_APPROVAL_BILLING")
  const security = textEnv(env, "G1_APPROVAL_SECURITY")
  if (confirm !== "run-disposable-g1-qualification" || billing !== "approved" || security !== "approved") {
    throw new PreflightError("approval_required")
  }
  const approvalRef = textEnv(env, "G1_APPROVAL_REF")
  if (approvalRef.length < 8 || approvalRef.length > 256) throw new PreflightError("invalid_env")
  return {
    confirm, billing, security, approvalRef,
    maxContainers: boundedInteger(env, "G1_MAX_CONTAINERS", 16),
    maxContainerMinutes: boundedInteger(env, "G1_MAX_CONTAINER_MINUTES", 10_000),
    providerSpendCapUSD: boundedMoney(env, "G1_PROVIDER_SPEND_CAP_USD", 100),
  }
}

function requiredTenancyMode(env: Record<string, string | undefined>): string {
  const tenancyMode = textEnv(env, "G1_TENANCY_MODE")
  if (tenancyMode !== "strict") throw new PreflightError("invalid_env")
  return tenancyMode
}

function requiredBoundedEnv(env: Record<string, string | undefined>, name: string, min: number, max: number): string {
  const value = textEnv(env, name)
  if (value.length < min || value.length > max) throw new PreflightError("invalid_env")
  return value
}

export function readRequiredEnvironment(env: Record<string, string | undefined>): RequiredEnvironment {
  return {
    target: parseStagingTarget(env),
    approvals: parseApprovals(env),
    tenancyMode: requiredTenancyMode(env),
    imageProfile: requiredBoundedEnv(env, "G1_IMAGE_PROFILE", 3, 64),
    operatorToken: requiredBoundedEnv(env, "G1_OPERATOR_TOKEN", 16, 4_096),
    candidateCommit: textEnv(env, "G1_CANDIDATE_COMMIT"),
    expectedCommit: textEnv(env, "G1_EXPECTED_COMMIT"),
  }
}

export interface StagingWorkerConfigInput {
  vars: Record<string, string>
  secretNames: readonly string[]
  secretValues?: Record<string, string>
  stagingOrigin: string
}

function assertWorkerVars(vars: Record<string, string>, stagingOrigin: string): void {
  if (vars.TENANCY_MODE !== "strict") throw new PreflightError("invalid_worker_config")
  if (vars.APP_ORIGIN !== stagingOrigin) throw new PreflightError("invalid_worker_config")
  if (typeof vars.EMAIL_FROM !== "string" || vars.EMAIL_FROM.length === 0) {
    throw new PreflightError("invalid_worker_config")
  }
}

function validSecretValues(values: Record<string, string>): boolean {
  const vault = values.VAULT_MASTER_KEY ?? ""
  const auth = values.BETTER_AUTH_SECRET ?? ""
  const operator = values.OPERATOR_TOKEN ?? ""
  return /^[0-9a-f]{64}$/.test(vault) && auth.length >= 32 && operator.length >= 16
}

function assertWorkerSecrets(secretNames: readonly string[], values?: Record<string, string>): void {
  const required = ["OPERATOR_TOKEN", "VAULT_MASTER_KEY", "BETTER_AUTH_SECRET"]
  if (required.some(name => !secretNames.includes(name))) throw new PreflightError("invalid_worker_config")
  if (secretNames.includes("API_TOKEN") || secretNames.includes("MCP_TOKEN")) {
    throw new PreflightError("legacy_secret_present")
  }
  if (values && !validSecretValues(values)) throw new PreflightError("invalid_worker_config")
}

export function assertStagingWorkerConfig(input: StagingWorkerConfigInput): void {
  assertWorkerVars(input.vars, input.stagingOrigin)
  assertWorkerSecrets(input.secretNames, input.secretValues)
}

export function assertAppliedMigrations(applied: readonly string[]): void {
  for (const migration of REQUIRED_MIGRATIONS) {
    if (!applied.includes(migration)) throw new PreflightError("missing_migration")
  }
}

export interface PreflightSnapshot {
  candidate: { commit: string; workerVersion: string | null; images: CandidateImages; profile: string }
  environment: { label: string; host: string; tenancyMode: string; migrations: string[] }
}

export interface PreflightInput {
  target: StagingTarget
  approvals: ApprovalFlags
  tenancyMode: string
  imageProfile: string
  candidate: {
    commit: string
    expectedCommit: string
    images: CandidateImages
    profile: string
    migrationsPresent: readonly string[]
    sourceTexts: Record<string, string>
  }
  appliedMigrations: readonly string[]
  workerConfig: StagingWorkerConfigInput
  guard?: StagingGuardOptions
  workerVersion?: string | null
}

/** Compose every offline preflight guard and return only allowlisted receipt metadata. */
export function runPreflight(input: PreflightInput): PreflightSnapshot {
  assertStagingGuard(input.target, input.guard)
  if (input.approvals.confirm !== "run-disposable-g1-qualification" ||
    input.approvals.billing !== "approved" || input.approvals.security !== "approved") {
    throw new PreflightError("approval_required")
  }
  if (input.tenancyMode !== "strict") throw new PreflightError("invalid_env")
  assertCandidateReadiness({
    commit: input.candidate.commit,
    expectedCommit: input.candidate.expectedCommit,
    images: input.candidate.images,
    migrationsPresent: input.candidate.migrationsPresent,
    sourceTexts: input.candidate.sourceTexts,
  })
  assertAppliedMigrations(input.appliedMigrations)
  assertStagingWorkerConfig(input.workerConfig)
  if (input.candidate.profile !== input.imageProfile) throw new PreflightError("invalid_env")
  return {
    candidate: {
      commit: input.candidate.commit,
      workerVersion: input.workerVersion ?? null,
      images: { base: input.candidate.images.base, evented: input.candidate.images.evented },
      profile: input.candidate.profile,
    },
    environment: {
      label: input.target.runID,
      host: new URL(input.target.url).hostname,
      tenancyMode: input.tenancyMode,
      migrations: [...REQUIRED_MIGRATIONS],
    },
  }
}

interface RepoWranglerConfig {
  account_id?: string
  name?: string
  vars?: Record<string, string>
  containers?: Array<{ images?: { base?: { image?: string }; evented?: { image?: string } } }>
  r2_buckets?: Array<{ bucket_name?: string }>
  d1_databases?: Array<{ database_name?: string; database_id?: string }>
}

async function readRepoConfig(root: string): Promise<RepoWranglerConfig> {
  const text = await Bun.file(resolve(root, "wrangler.jsonc")).text()
  return JSON.parse(text.replace(/^\s*\/\/.*$/gm, "")) as RepoWranglerConfig
}

async function readRepoCommit(root: string): Promise<string> {
  const git = Bun.spawn(["git", "-C", root, "rev-parse", "HEAD"], { stdout: "pipe", stderr: "pipe" })
  const commit = (await new Response(git.stdout).text()).trim()
  if (await git.exited !== 0) throw new PreflightError("invalid_commit")
  return commit
}

async function readRepoSourceTexts(root: string): Promise<Record<string, string>> {
  const sourceTexts: Record<string, string> = {}
  for (const file of Object.keys(CANDIDATE_SOURCES)) {
    const path = resolve(root, file)
    if (await Bun.file(path).exists()) sourceTexts[file] = await Bun.file(path).text()
  }
  return sourceTexts
}

function firstOf<T>(values: readonly T[] | undefined): T | undefined {
  if (!Array.isArray(values)) return undefined
  return values[0]
}

function objectField<T extends object, K extends keyof T>(value: T | undefined, key: K): T[K] | undefined {
  if (value === undefined) return undefined
  return value[key]
}

function orDefault<T>(value: T | undefined, fallback: T): T {
  return value === undefined ? fallback : value
}

function imageFromConfig(config: RepoWranglerConfig, variant: "base" | "evented"): string {
  const container = firstOf(config.containers)
  const images = objectField(container, "images")
  const image = objectField(images, variant)
  return orDefault(objectField(image, "image"), "")
}

function imagesFromConfig(config: RepoWranglerConfig): CandidateImages {
  return {
    base: imageFromConfig(config, "base"),
    evented: imageFromConfig(config, "evented"),
  }
}

function productionFromConfig(config: RepoWranglerConfig): ProductionSurface {
  const defaultSurface = DEFAULT_PRODUCTION_SURFACE
  const appOrigin = orDefault(objectField(config.vars, "APP_ORIGIN"), defaultSurface.appOrigin)
  const d1 = firstOf(config.d1_databases)
  const r2 = firstOf(config.r2_buckets)
  return {
    workerName: orDefault(config.name, defaultSurface.workerName),
    accountID: orDefault(config.account_id, defaultSurface.accountID),
    host: new URL(appOrigin).hostname,
    appOrigin,
    d1DatabaseID: orDefault(objectField(d1, "database_id"), defaultSurface.d1DatabaseID),
    d1DatabaseName: orDefault(objectField(d1, "database_name"), defaultSurface.d1DatabaseName),
    r2BucketName: orDefault(objectField(r2, "bucket_name"), defaultSurface.r2BucketName),
    containerRegistryPrefix: defaultSurface.containerRegistryPrefix,
  }
}

/** Read the candidate pin data from this checkout without network or secret access. */
export async function loadRepoCandidate(root: string) {
  const [config, commit, migrationFiles, sourceTexts] = await Promise.all([
    readRepoConfig(root), readRepoCommit(root), readdir(resolve(root, "migrations")), readRepoSourceTexts(root),
  ])
  const migrations = migrationFiles.filter(name => name.endsWith(".sql"))
  return {
    commit, images: imagesFromConfig(config), migrations, sourceTexts,
    production: productionFromConfig(config), config,
  }
}

export function preflightErrorCode(error: unknown): string {
  return error instanceof PreflightError ? error.code : "preflight_failed"
}

function csvEnv(value: string | undefined, fallback: string[] = []): string[] {
  return value === undefined ? fallback : value.split(",").map(item => item.trim()).filter(Boolean)
}

if (import.meta.main) {
  try {
    const root = resolve(import.meta.dir, "../..")
    const repo = await loadRepoCandidate(root)
    if (process.argv.includes("--repo-only")) {
      assertCandidateReadiness({
        commit: repo.commit,
        expectedCommit: repo.commit,
        images: repo.images,
        migrationsPresent: repo.migrations,
        sourceTexts: repo.sourceTexts,
      })
      console.log(JSON.stringify({
        ok: true, mode: "repo", commit: repo.commit, images: repo.images,
        migrations: [...REQUIRED_MIGRATIONS], productionWorker: repo.production.workerName,
      }))
    } else {
      const env = readRequiredEnvironment(process.env)
      const origin = new URL(env.target.url).origin
      const workerVars = process.env.G1_WORKER_VARS_JSON
        ? JSON.parse(process.env.G1_WORKER_VARS_JSON) as Record<string, string>
        : { TENANCY_MODE: env.tenancyMode, APP_ORIGIN: origin, EMAIL_FROM: "g1q@staging.invalid" }
      const snapshot = runPreflight({
        target: env.target,
        approvals: env.approvals,
        tenancyMode: env.tenancyMode,
        imageProfile: env.imageProfile,
        candidate: {
          commit: repo.commit,
          expectedCommit: env.candidateCommit,
          images: repo.images,
          profile: env.imageProfile,
          migrationsPresent: repo.migrations,
          sourceTexts: repo.sourceTexts,
        },
        appliedMigrations: csvEnv(process.env.G1_APPLIED_MIGRATIONS),
        workerConfig: {
          vars: workerVars,
          secretNames: csvEnv(process.env.G1_WORKER_SECRET_NAMES, ["OPERATOR_TOKEN", "VAULT_MASTER_KEY", "BETTER_AUTH_SECRET"]),
          stagingOrigin: origin,
        },
        guard: {
          production: repo.production,
          sharedAccountApproved: process.env.G1_APPROVAL_SHARED_ACCOUNT === "approved",
        },
      })
      console.log(JSON.stringify({ ok: true, mode: "staging", ...snapshot }))
    }
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: { code: preflightErrorCode(error) } }))
    process.exitCode = 1
  }
}
