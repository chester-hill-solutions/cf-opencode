import {
  DEFAULT_PRODUCTION_SURFACE, PreflightError, REQUIRED_MIGRATIONS, assertCandidateReadiness,
  assertStagingWorkerConfig, type ApprovalFlags, type CandidateImages, type ProductionSurface,
  type StagingTarget,
} from "./preflight"
import {
  G1C_SYNTHETIC_MODEL_REF, G1C_SYNTHETIC_PROVIDER_ENV, G1C_SYNTHETIC_PROVIDER_MODE,
  g1cSyntheticProviderMode,
} from "../../src/g1c-synthetic"
import { r1_7StagingVars } from "./egress-fixture-contract"

export class StagingDeployError extends Error {
  readonly code: string

  constructor(code: string, message?: string) {
    super(message ?? code)
    this.name = "StagingDeployError"
    this.code = code
  }
}

export interface StagingApprovalBudget extends ApprovalFlags {
  sharedAccountApproved: boolean
}

export interface StagingDeployConfig {
  runID: string
  accountID: string
  workerName: string
  containerName: string
  d1Name: string
  r2Bucket: string
  url: string
  approvals: StagingApprovalBudget
  tenancyMode: string
  imageProfile: string
  workerVars: Record<string, string>
  secretNames: string[]
  secrets: Record<string, string>
  candidateCommit: string
  expectedCommit: string
}

export interface RepoRenderConfig {
  compatibilityDate?: string
  compatibilityFlags?: string[]
  crons?: string[]
  ratelimits?: Array<{ name?: string; namespaceID?: string; limit?: number; period?: number }>
}

export interface StagingRepoCandidate {
  commit: string
  images: CandidateImages
  migrationsPresent: readonly string[]
  sourceTexts: Record<string, string>
  config?: RepoRenderConfig
}

export interface StagingRepoState {
  production: ProductionSurface
  candidate: StagingRepoCandidate
}

export interface StagingDeployPlan {
  runID: string
  accountID: string
  workerName: string
  containerName: string
  d1Name: string
  r2Bucket: string
  url: string
  candidate: { commit: string; images: CandidateImages; profile: string }
  migrations: string[]
  workerVars: Record<string, string>
  secretNames: string[]
  approvals: Omit<StagingApprovalBudget, "confirm">
}

export const REQUIRED_SECRET_NAMES = ["OPERATOR_TOKEN", "VAULT_MASTER_KEY", "BETTER_AUTH_SECRET"] as const
export const DEFAULT_EMAIL_FROM = "g1q@staging.invalid"
const RUN_ID_PATTERN = /^g1q-[a-z0-9][a-z0-9-]{5,40}$/
const NAME_PATTERN = /^[a-z0-9][a-z0-9-]{2,62}$/
const COMMIT_PATTERN = /^[0-9a-f]{40}$/
const PROFILE_PATTERN = /^[a-z0-9-]{3,64}$/

function textEnv(env: Record<string, string | undefined>, name: string): string {
  const value = env[name]
  if (typeof value !== "string" || value.trim().length === 0) throw new PreflightError("missing_env")
  return value.trim()
}

function boundedInt(env: Record<string, string | undefined>, name: string, max: number): number {
  const value = Number(textEnv(env, name))
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new PreflightError("invalid_env")
  return value
}

function parseBudget(env: Record<string, string | undefined>): Pick<ApprovalFlags, "maxContainers" | "maxContainerMinutes" | "providerSpendCapUSD"> {
  const providerSpendCapUSD = Number(textEnv(env, "G1_PROVIDER_SPEND_CAP_USD"))
  if (!Number.isFinite(providerSpendCapUSD) || providerSpendCapUSD !== 0) throw new PreflightError("invalid_env")
  return {
    maxContainers: boundedInt(env, "G1_MAX_CONTAINERS", 16),
    maxContainerMinutes: boundedInt(env, "G1_MAX_CONTAINER_MINUTES", 10_000),
    providerSpendCapUSD,
  }
}

function parseApprovals(env: Record<string, string | undefined>): StagingApprovalBudget {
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
    sharedAccountApproved: env.G1_APPROVAL_SHARED_ACCOUNT === "approved",
    ...parseBudget(env),
  }
}

function defaultWorkerVars(env: Record<string, string | undefined>, origin: string, imageProfile: string): Record<string, string> {
  return {
    TENANCY_MODE: textEnv(env, "G1_TENANCY_MODE"),
    APP_ORIGIN: origin,
    EMAIL_FROM: DEFAULT_EMAIL_FROM,
    PROVIDER_CHANNEL_MODES: "off",
    CONTAINER_INSTANCE_PROFILE: imageProfile,
    // Disposable staging uses the zero-inference synthetic model fixture only.
    // Production config omits both values, so the fixture stays disabled there.
    OPENCODE_MODEL: G1C_SYNTHETIC_MODEL_REF,
    [G1C_SYNTHETIC_PROVIDER_ENV]: G1C_SYNTHETIC_PROVIDER_MODE,
    POLL_SECONDS: "2",
    // Staging may use a shorter inactivity window; production keeps 300 seconds.
    IDLE_CLOSE_SECONDS: "30",
    MCP_ENABLED: "1",
  }
}

function parseWorkerVarsJson(raw: string): Record<string, string> {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new PreflightError("invalid_env")
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new PreflightError("invalid_env")
  const entries = Object.entries(parsed as Record<string, unknown>)
  if (entries.some(([, value]) => typeof value !== "string")) throw new PreflightError("invalid_env")
  return Object.fromEntries(entries.map(([key, value]) => [key, value as string]))
}

function assertSyntheticStagingModel(vars: Record<string, string>): void {
  const mode = g1cSyntheticProviderMode(vars[G1C_SYNTHETIC_PROVIDER_ENV])
  if (mode !== G1C_SYNTHETIC_PROVIDER_MODE || vars.OPENCODE_MODEL !== G1C_SYNTHETIC_MODEL_REF) {
    throw new PreflightError("invalid_worker_config")
  }
}

function parseWorkerVars(env: Record<string, string | undefined>, origin: string, imageProfile: string): Record<string, string> {
  const raw = env.G1_WORKER_VARS_JSON
  const vars = raw === undefined || raw.trim().length === 0
    ? defaultWorkerVars(env, origin, imageProfile)
    : parseWorkerVarsJson(raw)
  if (vars.CONTAINER_INSTANCE_PROFILE === undefined) vars.CONTAINER_INSTANCE_PROFILE = imageProfile
  const forbidden = ["OPERATOR_TOKEN", "VAULT_MASTER_KEY", "BETTER_AUTH_SECRET", "API_TOKEN", "MCP_TOKEN"]
  if (forbidden.some(name => Object.hasOwn(vars, name))) throw new PreflightError("legacy_secret_present")
  if (vars.CONTAINER_INSTANCE_PROFILE !== imageProfile) throw new PreflightError("invalid_worker_config")
  assertSyntheticStagingModel(vars)
  const filter = (env.G1_SUITE_FILTER ?? "").split(",").map(item => item.trim()).filter(Boolean)
  if (filter.length === 0 || filter.includes("r1-7")) Object.assign(vars, r1_7StagingVars(origin))
  return vars
}

function csvEnv(value: string | undefined): string[] {
  const fallback = [...REQUIRED_SECRET_NAMES]
  if (value === undefined) return fallback
  return value.split(",").map(item => item.trim()).filter(Boolean)
}

function parseSecrets(env: Record<string, string | undefined>, secretNames: readonly string[]): Record<string, string> {
  const supported = new Set<string>(REQUIRED_SECRET_NAMES)
  if (secretNames.some(name => !supported.has(name))) throw new PreflightError("invalid_worker_config")
  const secrets: Record<string, string> = {
    OPERATOR_TOKEN: textEnv(env, "G1_OPERATOR_TOKEN"),
    VAULT_MASTER_KEY: textEnv(env, "G1_VAULT_MASTER_KEY"),
    BETTER_AUTH_SECRET: textEnv(env, "G1_BETTER_AUTH_SECRET"),
  }
  return secrets
}

/** Parse fresh, per-run staging config from environment. Never reads repo secret files. */
export function readStagingDeployConfig(env: Record<string, string | undefined>): StagingDeployConfig {
  const url = textEnv(env, "G1_STAGING_URL")
  let origin: string
  try {
    origin = new URL(url).origin
  } catch {
    throw new PreflightError("invalid_target")
  }
  if (!origin.startsWith("https://")) throw new PreflightError("invalid_target")
  const imageProfile = textEnv(env, "G1_IMAGE_PROFILE")
  if (!PROFILE_PATTERN.test(imageProfile)) throw new PreflightError("invalid_env")
  const tenancyMode = textEnv(env, "G1_TENANCY_MODE")
  if (tenancyMode !== "strict") throw new PreflightError("invalid_env")
  const secretNames = csvEnv(env.G1_WORKER_SECRET_NAMES)
  const secrets = parseSecrets(env, secretNames)
  return {
    runID: textEnv(env, "G1_RUN_ID"),
    accountID: textEnv(env, "G1_STAGING_ACCOUNT_ID"),
    workerName: textEnv(env, "G1_STAGING_WORKER_NAME"),
    containerName: textEnv(env, "G1_STAGING_CONTAINER_NAME"),
    d1Name: textEnv(env, "G1_STAGING_D1_NAME"),
    r2Bucket: textEnv(env, "G1_STAGING_R2_BUCKET"),
    url,
    approvals: parseApprovals(env),
    tenancyMode,
    imageProfile,
    workerVars: parseWorkerVars(env, origin, imageProfile),
    secretNames,
    secrets,
    candidateCommit: textEnv(env, "G1_CANDIDATE_COMMIT"),
    expectedCommit: textEnv(env, "G1_EXPECTED_COMMIT"),
  }
}

export interface StagingTeardownConfig {
  runID: string
  accountID: string
  workerName: string
  containerName: string
  d1Name: string
  d1ID?: string
  r2Bucket: string
  url: string
  sharedAccountApproved: boolean
}

/** Parse only the target identity needed for guarded teardown; production names are still refused. */
export function readStagingTeardownConfig(env: Record<string, string | undefined>): StagingTeardownConfig {
  if (textEnv(env, "G1_APPROVAL_CONFIRM") !== "run-disposable-g1-qualification") {
    throw new PreflightError("approval_required")
  }
  const d1ID = env.G1_STAGING_D1_ID?.trim()
  return {
    runID: textEnv(env, "G1_RUN_ID"),
    accountID: textEnv(env, "G1_STAGING_ACCOUNT_ID"),
    workerName: textEnv(env, "G1_STAGING_WORKER_NAME"),
    containerName: textEnv(env, "G1_STAGING_CONTAINER_NAME"),
    d1Name: textEnv(env, "G1_STAGING_D1_NAME"),
    ...(d1ID && d1ID.length > 0 ? { d1ID } : {}),
    r2Bucket: textEnv(env, "G1_STAGING_R2_BUCKET"),
    url: textEnv(env, "G1_STAGING_URL"),
    sharedAccountApproved: env.G1_APPROVAL_SHARED_ACCOUNT === "approved",
  }
}

function productionIDs(surface: ProductionSurface): Set<string> {
  return new Set([
    surface.workerName, surface.accountID, surface.host, surface.appOrigin,
    surface.d1DatabaseID, surface.d1DatabaseName, surface.r2BucketName,
    ...(surface.doIDs ?? []),
  ].filter(value => value.length > 0))
}

function assertRunScopedName(name: string, runID: string): void {
  if (!NAME_PATTERN.test(name) || !name.startsWith("g1q-") || !name.includes(runID)) {
    throw new PreflightError("run_scoped_name_required")
  }
}

type StagingIdentity = Pick<StagingDeployConfig, "runID" | "accountID" | "workerName" | "containerName" | "d1Name" | "r2Bucket" | "url">

function assertNotProductionResource(config: StagingIdentity, surface: ProductionSurface, sharedAccountApproved: boolean): void {
  if (config.accountID === surface.accountID && !sharedAccountApproved) throw new PreflightError("production_account")
  if (config.workerName === surface.workerName || productionIDs(surface).has(config.containerName)) {
    throw new PreflightError("production_worker")
  }
  if (config.d1Name === surface.d1DatabaseName || config.r2Bucket === surface.r2BucketName) {
    throw new PreflightError("production_resource")
  }
}

function assertRunScopedIdentity(config: StagingIdentity): void {
  if (!RUN_ID_PATTERN.test(config.runID)) throw new PreflightError("run_scoped_name_required")
  for (const name of [config.workerName, config.containerName, config.d1Name, config.r2Bucket]) {
    assertRunScopedName(name, config.runID)
  }
}

function assertStagingUrl(config: StagingIdentity, surface: ProductionSurface): void {
  let parsed: URL
  try {
    parsed = new URL(config.url)
  } catch {
    throw new PreflightError("invalid_target")
  }
  if (parsed.protocol !== "https:") throw new PreflightError("invalid_target")
  const prodHost = new URL(surface.appOrigin).hostname
  if (parsed.hostname === surface.host || parsed.hostname === prodHost || config.url.includes(surface.host) ||
    config.url.includes(prodHost)) {
    throw new PreflightError("production_host")
  }
  if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") throw new PreflightError("invalid_target")
}

function assertProductionFree(config: StagingIdentity,
  surface: ProductionSurface, sharedAccountApproved: boolean): void {
  assertNotProductionResource(config, surface, sharedAccountApproved)
  assertRunScopedIdentity(config)
  assertStagingUrl(config, surface)
}

/** Refuse production account/worker/DB/bucket/container/URL before any provisioning command. */
export function assertStagingDeployGuard(
  config: StagingIdentity & { approvals: Pick<StagingApprovalBudget, "sharedAccountApproved"> },
  surface: ProductionSurface = DEFAULT_PRODUCTION_SURFACE,
): void {
  assertProductionFree(config, surface, config.approvals.sharedAccountApproved)
}

function approvalFlagsValid(approvals: StagingApprovalBudget): boolean {
  return approvals.confirm === "run-disposable-g1-qualification" &&
    approvals.billing === "approved" && approvals.security === "approved"
}

function approvalRefValid(ref: string): boolean {
  return ref.length >= 8 && ref.length <= 256
}

function approvalCapsValid(approvals: StagingApprovalBudget): boolean {
  const containersOk = approvals.maxContainers >= 1 && approvals.maxContainers <= 16
  const minutesOk = approvals.maxContainerMinutes >= 1 && approvals.maxContainerMinutes <= 10_000
  return containersOk && minutesOk && approvals.providerSpendCapUSD === 0
}

function assertDeployApprovalBudget(approvals: StagingApprovalBudget): void {
  if (!approvalFlagsValid(approvals)) throw new PreflightError("approval_required")
  if (!approvalCapsValid(approvals) || !approvalRefValid(approvals.approvalRef)) {
    throw new PreflightError("invalid_env")
  }
}

function hasEverySecretValue(config: StagingDeployConfig): boolean {
  return config.secretNames.every(name => typeof config.secrets[name] === "string" &&
    config.secrets[name].trim().length > 0)
}

export function assertStagingWorkerDeployConfig(config: StagingDeployConfig): void {
  if (config.tenancyMode !== "strict" || !PROFILE_PATTERN.test(config.imageProfile)) {
    throw new PreflightError("invalid_env")
  }
  assertDeployApprovalBudget(config.approvals)
  assertStagingWorkerConfig({
    vars: config.workerVars,
    secretNames: config.secretNames,
    secretValues: config.secrets,
    stagingOrigin: new URL(config.url).origin,
  })
  if (!hasEverySecretValue(config) || config.workerVars.CONTAINER_INSTANCE_PROFILE !== config.imageProfile) {
    throw new PreflightError("invalid_worker_config")
  }
}

/** Validate a deployment config against injected repo candidate state without touching the network. */
export function validateStagingDeployConfig(
  config: StagingDeployConfig,
  repo: StagingRepoState,
): StagingDeployPlan {
  assertStagingDeployGuard({ ...config, approvals: config.approvals }, repo.production)
  assertStagingWorkerDeployConfig(config)
  if (!COMMIT_PATTERN.test(config.expectedCommit) || repo.candidate.commit !== config.candidateCommit ||
    config.candidateCommit !== config.expectedCommit) {
    throw new PreflightError("invalid_commit")
  }
  assertCandidateReadiness({
    commit: repo.candidate.commit,
    expectedCommit: config.expectedCommit,
    images: repo.candidate.images,
    migrationsPresent: repo.candidate.migrationsPresent,
    sourceTexts: repo.candidate.sourceTexts,
  })
  return {
    runID: config.runID,
    accountID: config.accountID,
    workerName: config.workerName,
    containerName: config.containerName,
    d1Name: config.d1Name,
    r2Bucket: config.r2Bucket,
    url: config.url,
    candidate: {
      commit: repo.candidate.commit,
      images: { ...repo.candidate.images },
      profile: config.imageProfile,
    },
    migrations: [...REQUIRED_MIGRATIONS],
    workerVars: { ...config.workerVars },
    secretNames: [...config.secretNames],
    approvals: {
      billing: config.approvals.billing,
      security: config.approvals.security,
      approvalRef: config.approvals.approvalRef,
      sharedAccountApproved: config.approvals.sharedAccountApproved,
      maxContainers: config.approvals.maxContainers,
      maxContainerMinutes: config.approvals.maxContainerMinutes,
      providerSpendCapUSD: config.approvals.providerSpendCapUSD,
    },
  }
}

export function targetFromDeploy(
  config: StagingDeployConfig,
  d1DatabaseID: string,
): StagingTarget {
  return {
    url: config.url,
    workerName: config.workerName,
    accountID: config.accountID,
    d1DatabaseID,
    d1DatabaseName: config.d1Name,
    r2BucketName: config.r2Bucket,
    runID: config.runID,
    durableObjectIDs: [],
  }
}

export function stagingDeployErrorCode(error: unknown): string {
  if (error instanceof StagingDeployError) return error.code
  return error instanceof PreflightError ? error.code : "staging_deploy_failed"
}
