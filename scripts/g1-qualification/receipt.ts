export const RECEIPT_SCHEMA = "g1-qualification/v1"

export type ObservedScalar = string | number | boolean | null
export type ObservedValue = ObservedScalar | readonly ObservedScalar[]

export interface ReceiptCheck {
  checkID: string
  expected: string | number | boolean
  observed: Record<string, ObservedValue>
  pass: boolean
  latencyMs?: number
  counts?: Record<string, number>
  inputHashes?: string[]
}

export interface CandidateSnapshot {
  commit: string
  workerVersion: string | null
  images: { base: string; evented: string }
  profile: string
}

export interface EnvironmentSnapshot {
  label: string
  host: string
  tenancyMode: string
  migrations: string[]
}

export interface CleanupReceipt {
  attempted: boolean
  confirmed: boolean
  workerAbsent: boolean
  containerAppsAbsent: boolean
  d1Absent: boolean
  r2Absent: boolean
}

export interface QualificationReceipt {
  schema: typeof RECEIPT_SCHEMA
  suite: string
  runID: string
  generatedAt: string
  candidate: CandidateSnapshot
  environment: EnvironmentSnapshot
  checks: ReceiptCheck[]
  limitations: string[]
  residuals: string[]
  cleanup: CleanupReceipt
}

export const OBSERVED_KEY_ALLOWLIST: ReadonlySet<string> = new Set([
  "status", "code", "httpStatus", "expectedStatus", "limit", "scope", "used", "max", "retryAt",
  "metric", "state", "phase", "activeTurnID", "queueDepth", "checkpointAt", "restored",
  "runtimeGeneration", "startMode", "containerRunning", "streamState", "sessionID", "available", "snapshot",
  "verifiedAt", "fromTurnID", "accountingState", "cancellationRequested", "cancellationObservedStop",
  "cancellationSettled", "latencyMs", "eventsAfterRevocation", "terminalFrame", "leaseReleased",
  "leaseRetained", "holdRetained", "blockedState", "blockedLimit", "blockedScope", "blockedCode",
  "blockedVisible", "turnID", "queuePosition", "persisted", "foreignDenied", "positiveControl",
  "ownReadOk", "listingOwnOnly", "usageScoped", "preferencesScoped", "limitsPresent",
  "usageLimitsPresent", "projectionMatches", "retryAfterPresent", "failedClosed", "policyRestored",
  "noTurnCreated", "noHoldCreated", "acceptedStatus", "queuedStatus", "deniedCount", "deniedAll",
  "secretsAbsent", "recoveryStable", "actionsPresent", "snapshotID", "leaseCount",
  "leasesExpectedOnly", "limitsReadable", "present", "absent", "resource", "reason", "stage", "fixtureCode", "variant",
  "mode", "recovered", "restoredSameSession", "turnCount", "sameSession", "runtimeGenerationPresent",
  "checkpointAdvanced", "stopConfirmed", "quotaMetric", "expectedLimit", "expectedScope",
  "observedLimit", "observedScope", "usedValue", "maxValue", "blockedCodePresent",
  "blockedLimitPresent", "blockedScopePresent", "blockedStatePresent", "count", "expectedCount",
  "expected", "residual", "client", "scenario", "parityMatched", "turnIDMatched", "sseResumed", "resetFrames",
  "cliStatus", "neutralStatus", "mcpStatus", "browserPhaseGated", "slackPhaseGated", "duplicateTurnAbsent",
  "answerAccepted", "answerRefused", "cancelStatus", "timeoutStatus", "idempotentReplay", "changedDigestRejected",
  "steerWithoutTurnRejected", "interruptSettled", "unreadableStateRefused", "replayNoDispatch", "unknownNotSettled",
  "secretLeak", "storageRefused", "priorArchiveIntact", "storageCommitted", "metricMatched", "unknownUsageBlocker",
  "admissionCeilingCaveat", "alertsEvaluated", "alertSeverityMatched", "alertNamesMatched", "alertDeliveryGap",
  "leaseCutoverBlocked", "stopFailedRetained", "releasePending", "retryMetadataPresent", "capResetRun",
  "minutesMetered", "minutesExhausted", "tenantIsolated", "vaultScoped", "providerCiphertextOnly", "seedScoped",
  "prefixOwned", "checkpointScoped", "workspaceScoped", "browserBoundaryHeld", "csrfDenied", "sessionRevoked",
  "mcpPrincipalScoped", "d1FaultFailClosed", "missingTenancyFailClosed", "tableFaultFailClosed", "tenantProbeRejected",
  "legacyTokenRejected", "r2ListingOwnOnly", "foreignMarkerAbsent", "ownMarkerPresent", "plaintextSecretAbsent",
  "ciphertextStored", "objectPrefixOwned", "foreignPrefixDenied", "checkpointOwned", "workspaceBindingSeparate",
  "recycled", "startModeBefore", "startModeAfter", "restoredAfterRestart", "checkpointBefore", "checkpointAfter",
  "sameTurnHistory", "idleClosed", "leaseReleasedAfterStop", "leaseRenewed", "expiryExtended", "missingCheckpointVisible",
  "noStateLoss", "snapshotInvalidated", "coldRestoreObserved", "sameTurnIdentity", "turnHistoryPreserved",
  "imageIdentityMatches", "profileMatches", "sourceHashMatches", "isolatedPath", "trustedResidualObserved",
  "credentialsAbsent", "providerJsonOk", "providerSseOk", "wrongTokenRejected", "wrongModelRejected",
  "wrongPathRejected", "wrongMethodRejected", "hostSpoofRejected", "directEgressBlocked",
  "crossTenantCredentialDenied", "expiredGrantRejected", "revokedGrantRejected", "stateScanComplete",
  "peerScanComplete", "configHasScopedToken", "upstreamSecretAbsent", "repoTestClean", "checkpointClean",
  "trustedReadable", "trustedResidualRecorded", "gitCloneOk", "gitScopedConfig", "gitTokenAbsent",
  "gitTokenAbsentCheckpoint", "gitWrongScopeDenied", "gitWrongHostDenied", "gitWrongPathDenied",
  "gitWrongTokenDenied", "gitPushDenied", "gitDirectDenied", "webhookBadSignatureRejected",
  "webhookMissingSignatureRejected", "webhookValidAccepted", "webhookReplayDeduplicated",
  "webhookOversizeRejected", "webhookSecretAbsent", "webhookOutboundAttempts", "ssrfBlocked",
  "browserRequiredFailsClosed", "browserEnvStripped", "browserTokenMode0600", "browserInlineSecretAbsent",
  "browserWrongTokenDenied", "browserOutsideInterceptor", "browserClaimExcluded", "mcpAbsentDenied",
  "mcpOperatorDenied", "mcpForeignDenied", "mcpRevokedDenied", "mcpIsolationHeld", "mcpSecretAbsent",
  "agentToolHeaderRequired", "agentToolTokenAccepted", "agentToolTenantRejected", "agentToolOperatorRejected",
  "agentToolUnknownTokenRejected", "agentToolValidRouteClaimed", "controlTokenAbsentFromAgent", "archiveClean",
  "archiveContainsScopedConfig", "secretAbsent", "ownMcpOk", "branchChecks", "missingHeader", "tenantRejected",
  "operatorRejected", "foreignRejected", "boundaryChecks", "browserReady", "restoredProxyHealthy",
  "scopeTokenMismatchRejected", "sdkMarker", "upstreamUnavailable",
  "agentToolForeignDenied", "agentToolSecretAbsent", "selfApprovalResidualObserved", "approvalBoundaryClaimed",
  "upstreamSecretInState", "upstreamSecretInEnv", "upstreamSecretInPeers", "repoTestLeaked",
  "gitScopedHeaderDecoded", "browserInlineSecretFoundInProcess", "browserInlineSecretFoundInFiles",
  "browserChromiumBinaryAbsent", "browserChromiumProcessAbsent", "agentToolTokenMatchesDerivation",
  "controlTokenInPeerEnv", "controlTokenInStateOrWorkspace", "branchAbsentDenied", "branchOperatorDenied",
  "branchExpiredDenied", "branchForeignDenied", "branchValidAccepted",
  "excludedFromClaim", "pathObserved", "basePathObserved", "eventedPathObserved", "internetPolicy", "diagnostic",
  "secretScanClean", "markerScanClean", "checkpointOwnedBeforeRead", "crossTenantUnchanged",
  "sameConversationState", "authRejected", "sessionCookieScoped", "agentSwitchDenied", "originRejected",
  "failVisible", "queuedClearedOnly", "leaseBefore",
  "activeObservedRunning", "activeSubmitStatus", "queuedCancelStatus", "queuedCleared", "queuedCancelObservedStop",
  "queuedCancelSettled", "activeTurnPresent", "activeTurnState", "queuedTurnState", "queuedTurnCleared",
  "noQueuedTurnsRemaining", "faultSeamAvailable", "deployedResidual", "verification", "offlineContract",
  "queuedSubmitAttempts", "queuedSubmitRateLimited", "queuedSubmitRetryAfter", "queuedSubmitWaitMs", "queuedSubmitCode",
  "checkpointPending", "checkpointFailurePhase", "checkpointFailureReason",
])

export const COUNT_KEY_ALLOWLIST: ReadonlySet<string> = new Set([
  "attempts", "events", "postRevocationEvents", "requests", "migrations", "leases", "turns",
  "denied", "allowed", "checks", "polls", "elapsedMs", "tokens", "markers", "frames", "clients",
  "scenarios", "alerts", "objects",
])

const TOP_KEYS = ["schema", "suite", "runID", "generatedAt", "candidate", "environment", "checks", "limitations", "residuals", "cleanup"]
const CANDIDATE_KEYS = ["commit", "workerVersion", "images", "profile"]
const IMAGE_KEYS = ["base", "evented"]
const ENVIRONMENT_KEYS = ["label", "host", "tenancyMode", "migrations"]
const CLEANUP_KEYS = ["attempted", "confirmed", "workerAbsent", "containerAppsAbsent", "d1Absent", "r2Absent"]
const CHECK_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{2,160}$/
const COMMIT_PATTERN = /^[0-9a-f]{40}$/
const HASH_PATTERN = /^[0-9a-f]{64}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function exactKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  const keys = Object.keys(record)
  return keys.length === allowed.length && allowed.every(key => Object.hasOwn(record, key))
}

function optionalExactKeys(record: Record<string, unknown>, required: readonly string[], optional: readonly string[]): boolean {
  const allowed = new Set([...required, ...optional])
  return Object.keys(record).every(key => allowed.has(key)) &&
    required.every(key => Object.hasOwn(record, key))
}

function validScalar(value: unknown): value is ObservedScalar {
  if (value === null || typeof value === "boolean") return true
  if (typeof value === "number") return Number.isFinite(value)
  return typeof value === "string" && value.length <= 256 && !value.includes("\n")
}

function validObservedValue(value: unknown): value is ObservedValue {
  if (validScalar(value)) return true
  if (!Array.isArray(value) || value.length > 64) return false
  return value.every(item => validScalar(item) && (item === null || String(item).length <= 128))
}

function validExpected(value: unknown): boolean {
  if (typeof value === "boolean" || typeof value === "number") return typeof value !== "number" || Number.isFinite(value)
  return typeof value === "string" && value.length > 0 && value.length <= 160 && !value.includes("\n")
}

function validateObservedEntry(key: string, value: unknown, index: number, errors: string[]): void {
  if (!OBSERVED_KEY_ALLOWLIST.has(key)) errors.push(`checks[${index}].observed.${key} not allowlisted`)
  if (!validObservedValue(value)) errors.push(`checks[${index}].observed.${key}`)
}

function validateObserved(observed: unknown, index: number, errors: string[]): void {
  if (!isRecord(observed)) {
    errors.push(`checks[${index}].observed`)
    return
  }
  for (const [key, value] of Object.entries(observed)) validateObservedEntry(key, value, index, errors)
}

function validateLatencyMs(value: unknown, index: number, errors: string[]): void {
  if (value === undefined) return
  const valid = typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 86_400_000
  if (!valid) errors.push(`checks[${index}].latencyMs`)
}

function validateCountEntry(key: string, value: unknown, index: number, errors: string[]): void {
  if (!COUNT_KEY_ALLOWLIST.has(key)) errors.push(`checks[${index}].counts.${key} not allowlisted`)
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) errors.push(`checks[${index}].counts.${key}`)
}

function validateCounts(counts: unknown, index: number, errors: string[]): void {
  if (counts === undefined) return
  if (!isRecord(counts)) {
    errors.push(`checks[${index}].counts`)
    return
  }
  for (const [key, value] of Object.entries(counts)) validateCountEntry(key, value, index, errors)
}

function validateHashes(value: unknown, index: number, errors: string[]): void {
  if (value === undefined) return
  const invalid = !Array.isArray(value) || value.length > 16 ||
    value.some(item => typeof item !== "string" || !HASH_PATTERN.test(item))
  if (invalid) errors.push(`checks[${index}].inputHashes`)
}

function validCheck(check: unknown, index: number, errors: string[]): void {
  if (!isRecord(check) || !optionalExactKeys(check, ["checkID", "expected", "observed", "pass"], ["latencyMs", "counts", "inputHashes"])) {
    errors.push(`checks[${index}] shape`)
    return
  }
  if (typeof check.checkID !== "string" || !CHECK_ID_PATTERN.test(check.checkID)) errors.push(`checks[${index}].checkID`)
  if (!validExpected(check.expected)) errors.push(`checks[${index}].expected`)
  if (typeof check.pass !== "boolean") errors.push(`checks[${index}].pass`)
  validateObserved(check.observed, index, errors)
  validateLatencyMs(check.latencyMs, index, errors)
  validateCounts(check.counts, index, errors)
  validateHashes(check.inputHashes, index, errors)
}

function validStrings(value: unknown): boolean {
  return Array.isArray(value) && value.length <= 64 &&
    value.every(item => typeof item === "string" && item.length <= 500 && !item.includes("\n"))
}

function boundedText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max
}

function shortText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max
}

function validateImages(images: unknown, errors: string[]): void {
  if (!isRecord(images) || !exactKeys(images, IMAGE_KEYS)) {
    errors.push("candidate.images shape")
    return
  }
  for (const key of IMAGE_KEYS) {
    if (!boundedText(images[key], 512)) errors.push(`candidate.images.${key}`)
  }
}

function validateWorkerVersion(value: unknown, errors: string[]): void {
  if (value === null || shortText(value, 160)) return
  errors.push("candidate.workerVersion")
}

function validateCandidate(candidate: unknown, errors: string[]): void {
  if (!isRecord(candidate) || !exactKeys(candidate, CANDIDATE_KEYS)) {
    errors.push("candidate shape")
    return
  }
  if (typeof candidate.commit !== "string" || !COMMIT_PATTERN.test(candidate.commit)) errors.push("candidate.commit")
  validateWorkerVersion(candidate.workerVersion, errors)
  if (!boundedText(candidate.profile, 64)) errors.push("candidate.profile")
  validateImages(candidate.images, errors)
}

function validHost(value: unknown): boolean {
  if (!boundedText(value, 256)) return false
  return !value.includes("/") && !value.includes(" ")
}

function validateMigrations(value: unknown, errors: string[]): void {
  const invalid = !Array.isArray(value) || value.length > 64 ||
    value.some(item => !shortText(item, 128))
  if (invalid) errors.push("environment.migrations")
}

function validateEnvironment(environment: unknown, errors: string[]): void {
  if (!isRecord(environment) || !exactKeys(environment, ENVIRONMENT_KEYS)) {
    errors.push("environment shape")
    return
  }
  if (!boundedText(environment.label, 128)) errors.push("environment.label")
  if (!validHost(environment.host)) errors.push("environment.host")
  if (!shortText(environment.tenancyMode, 64)) errors.push("environment.tenancyMode")
  validateMigrations(environment.migrations, errors)
}

function validateCleanup(cleanup: unknown, errors: string[]): void {
  if (!isRecord(cleanup) || !exactKeys(cleanup, CLEANUP_KEYS)) {
    errors.push("cleanup shape")
    return
  }
  for (const key of CLEANUP_KEYS) if (typeof cleanup[key] !== "boolean") errors.push(`cleanup.${key}`)
}

export interface ReceiptValidation {
  ok: boolean
  errors: string[]
}

function validateHeader(value: Record<string, unknown>, errors: string[]): void {
  if (value.schema !== RECEIPT_SCHEMA) errors.push("schema")
  if (typeof value.suite !== "string" || !/^[a-z0-9][a-z0-9-]{1,40}$/.test(value.suite)) errors.push("suite")
  if (typeof value.runID !== "string" || !/^g1q-[a-z0-9][a-z0-9-]{5,40}$/.test(value.runID)) errors.push("runID")
  if (typeof value.generatedAt !== "string" || Number.isNaN(Date.parse(value.generatedAt))) errors.push("generatedAt")
}

function validateChecks(value: unknown, errors: string[]): void {
  if (!Array.isArray(value) || value.length === 0 || value.length > 500) {
    errors.push("checks array")
    return
  }
  value.forEach((check, index) => validCheck(check, index, errors))
}

/** Strict allowlisted g1-qualification/v1 receipt validator. */
export function validateReceipt(value: unknown): ReceiptValidation {
  const errors: string[] = []
  if (!isRecord(value) || !exactKeys(value, TOP_KEYS)) return { ok: false, errors: ["top-level shape"] }
  validateHeader(value, errors)
  validateCandidate(value.candidate, errors)
  validateEnvironment(value.environment, errors)
  validateChecks(value.checks, errors)
  if (!validStrings(value.limitations)) errors.push("limitations")
  if (!validStrings(value.residuals)) errors.push("residuals")
  validateCleanup(value.cleanup, errors)
  return { ok: errors.length === 0, errors }
}

export interface RedactionSubject {
  secrets?: readonly string[]
  markers?: readonly string[]
}

const FORBIDDEN_PATTERNS: ReadonlyArray<{ id: string; pattern: RegExp }> = [
  { id: "api_key_token", pattern: /ska_v1_[A-Za-z0-9_-]{8,}/ },
  { id: "bearer_value", pattern: /Bearer\s+[A-Za-z0-9._~+/-]{8,}/i },
  { id: "upstream_marker", pattern: /R1_7A_UPSTREAM_/ },
  { id: "operator_token", pattern: /g1q_op_[A-Za-z0-9_-]{8,}/ },
  { id: "synthetic_marker", pattern: /G1Q_[A-Za-z0-9_-]{6,}/ },
]

function exactSubjectFindings(serialized: string, subject: RedactionSubject): string[] {
  const candidates = [...(subject.secrets ?? []), ...(subject.markers ?? [])]
  const present = candidates.some(value => typeof value === "string" && value.length >= 4 && serialized.includes(value))
  return present ? ["generated_secret_or_marker_present"] : []
}

function patternFindings(serialized: string): string[] {
  return FORBIDDEN_PATTERNS.filter(item => item.pattern.test(serialized)).map(item => item.id)
}

/** Find generated secrets/markers or credential-shaped strings; returns labels only, never values. */
export function redactionFindings(value: unknown, subject: RedactionSubject = {}): string[] {
  const serialized = JSON.stringify(value) ?? ""
  return [...new Set([...exactSubjectFindings(serialized, subject), ...patternFindings(serialized)])].sort()
}

export class ReceiptError extends Error {
  readonly code: "invalid_receipt" | "redaction_failed"
  readonly details: string[]

  constructor(code: "invalid_receipt" | "redaction_failed", details: string[]) {
    super(code)
    this.name = "ReceiptError"
    this.code = code
    this.details = details
  }
}

export function assertValidReceipt(value: unknown): asserts value is QualificationReceipt {
  const result = validateReceipt(value)
  if (!result.ok) throw new ReceiptError("invalid_receipt", result.errors)
}

/** Validate schema and scan the serialized receipt for generated secrets/markers. */
export function assertRedactedReceipt(value: unknown, subject: RedactionSubject = {}): void {
  assertValidReceipt(value)
  const findings = redactionFindings(value, subject)
  if (findings.length > 0) throw new ReceiptError("redaction_failed", findings)
}

export function serializeReceipt(receipt: QualificationReceipt, subject: RedactionSubject = {}): string {
  assertRedactedReceipt(receipt, subject)
  return JSON.stringify(receipt, null, 2) + "\n"
}

function markdownValue(value: ObservedValue): string {
  if (Array.isArray(value)) return value.map(item => String(item)).join(", ")
  return String(value)
}

/** Redacted, allowlisted Markdown summary generated from a validated receipt. */
export function renderReceiptMarkdown(receipt: QualificationReceipt, subject: RedactionSubject = {}): string {
  assertRedactedReceipt(receipt, subject)
  const passed = receipt.checks.filter(check => check.pass).length
  const lines = [
    `# G1 qualification receipt — ${receipt.suite}`,
    "",
    `- Schema: ${receipt.schema}`,
    `- Run: ${receipt.runID}`,
    `- Generated: ${receipt.generatedAt}`,
    `- Commit: ${receipt.candidate.commit}`,
    `- Images: base ${receipt.candidate.images.base}; evented ${receipt.candidate.images.evented}`,
    `- Profile: ${receipt.candidate.profile}`,
    `- Environment: ${receipt.environment.label} (${receipt.environment.host}), tenancy ${receipt.environment.tenancyMode}`,
    `- Migrations: ${receipt.environment.migrations.join(", ")}`,
    `- Checks: ${passed}/${receipt.checks.length} passed`,
    `- Cleanup confirmed: ${receipt.cleanup.confirmed}`,
    "",
    "| Check | Expected | Observed | Pass |",
    "|---|---|---|---|",
    ...receipt.checks.map(check => {
      const observed = Object.entries(check.observed)
        .map(([key, value]) => `${key}=${markdownValue(value)}`).join("; ")
      return `| ${check.checkID} | ${String(check.expected)} | ${observed} | ${check.pass} |`
    }),
    "",
    "## Limitations",
    ...receipt.limitations.map(item => `- ${item}`),
    "",
    "## Residuals",
    ...receipt.residuals.map(item => `- ${item}`),
    "",
  ]
  return lines.join("\n")
}
