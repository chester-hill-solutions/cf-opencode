/** Native-check grant constants and default command returned by Blood. */
export interface NativeCheckGrantConstantsJson {
  testScope: "workspace-test-v1"
  writeScope: "workspace-write-v1"
  prefix: string
  lifetimeMs: number
  writePathLimit: number
  pathBytes: number
  maxPathDepth: number
  defaultArgv: string[]
  deniedError: string
}

/** JSON result and query types shared by the Blood loader and backend modules. */
export interface LeaseDecisionInput {
  leases: { id: string; expiresAt: number }[]
  id: string
  now: number
  ttlMs: number
  cap: number
}

export interface LeaseDecisionJson {
  grant: boolean
  expiresAt: number
  active: number
  refreshed: boolean
  retryAt: number
}

export interface PolicyParseResultJson {
  ok: boolean
  error: string
  policy: { mode: "on" | "off" | "filtered"; hosts: string[] }
}

export interface WorkOrderOutputJson {
  error: "invalid_work_order" | "work_order_goal_too_long" | null
  has_order: boolean
  goal: string | null
  context: string | null
  constraints: string | null
  acceptance_criteria: string | null
}

export interface AlertJson {
  name: string
  message: string
  value: number
  severity: "escalation" | "notice"
}

export interface SseParseResultJson {
  messages: { event: string | null; data: string | null; id: string | null }[]
  rest: string
}

export interface TurnPairJson {
  present: boolean
  user: string
  assistant: string
}

export interface TurnFailureJson {
  present: boolean
  message: string
  at_present: boolean
  at: number
  id_present: boolean
  id: string
}

export interface UsageEventResultJson {
  outcome: "usage" | "none" | "error" | "unknown_price"
  error: string
  report: {
    sourceID: string
    sessionID: string
    date: string
    costUSD: number
    input: number
    output: number
    seq: number
    assistantMessageID: string | null
  }
}

export interface ReconciledUsageCostJson {
  error: string
  costUSD: number | null
  knownUSD: number
  unknownSourceIDs: string[]
}

export interface ParseEventResultJson {
  ok: boolean
  reason: string
  event: {
    repository: string
    repositoryID: number
    pullNumber: number
    baseBranch: string
    baseRepositoryID: number
    headSHA: string
    draft: boolean
    labels: string[]
    state: string
    reviewer: { kind: string; id: number }
  }
}

export interface GitHubReviewMatchJson {
  matched: boolean
  reason: string
  missingLabels: string[] | null
}

export interface SettlementStatusJson {
  present: boolean
  state: "progressing" | "retrying" | "needs_operator"
  reason: string
  attempts: number
  pausedAt: number | null
  lastAttemptAt: number | null
  nextRetryAt: number | null
  hold: boolean
}

export interface PublicationReceiptJson {
  schemaVersion: number
  requestID: string
  repository: string
  branch: string
  baseBranch: string
  commit: string
  pullRequest: { number: number; url: string; draft: boolean }
  publishedAt: number
}

export interface PublicationReceiptResultJson {
  ok: boolean
  receipt: PublicationReceiptJson
}

export interface ObserveResultJson {
  start: number
  reply: string
  settled: boolean
  failure: TurnFailureJson
  tool_activity_present: boolean
  tool_activity: number
}

export interface TurnRetryStatusJson {
  present: boolean
  attempts: number
  limit: number
  nextAttemptAt: number
  reason: string
  prompted: boolean
}

export interface ReconciliationQuiescenceJson {
  sessionID: string
  runtimeGeneration: string
  contextDigest: string
  waited: boolean
  inboxEmpty: boolean
  permissionsEmpty: boolean
  formsEmpty: boolean
}

export interface OperatorReconciliationProposalJson {
  receiptID: string
  conversationID: string
  sessionID: string
  reservationID: string
  originDate: string
  usageDate: string | null
  expectedLedgerSnapshotID: string
  expectedLocalSnapshotID: string
  quiescence: ReconciliationQuiescenceJson
  quiescenceDigest: string
  kind: string
  actualCostUSD: number | null
  input: number | null
  output: number | null
  assistantMessageID: string | null
  evidenceReference: string
  evidenceSHA256: string
  operator: string
  approvalReference: string
  acceptUnknownRisk: boolean | null
}

export interface ParseProposalResultJson {
  ok: boolean
  error: string
  value: OperatorReconciliationProposalJson
}

export interface TriageSectionJson {
  path: string
  lines: string | null
  why: string
}

export interface TriageJson {
  summary: string
  priority: string | null
  priorityConfidence: string
  priorityReason: string
  missingInfo: string[]
  questions: string[]
  codeSections: TriageSectionJson[]
  nextStep: string
}

export interface TriageParseJson {
  ok: boolean
  error: string
  triage: TriageJson
}

export interface VerifySectionsJson {
  kept: TriageSectionJson[]
  dropped: TriageSectionJson[]
}

export interface SlackSegmentsJson {
  segments: string[]
  text: string
}

export interface SlackModelRefInput {
  providerID: string
  id: string
  variant?: string | null
}

export interface SlackModelSummaryJson {
  providerID: string
  id: string
  name?: string | null
  status?: string | null
  enabled?: boolean | null
  type?: string | null
}

export interface SlackSessionSummaryJson {
  id: string
  title?: string | null
  time?: { updated?: number | null } | null
  model?: SlackModelRefInput | null
}

export interface SlackModelListInput {
  models: SlackModelSummaryJson[]
  current: string | null
  limit: number | null
}

export interface SlackModelSuggestionsInput {
  models: SlackModelSummaryJson[]
  ref: string
  limit: number | null
}

export interface SlackRelativeTimeInput {
  timestamp: number | null
  now: number
}

export interface SlackSessionListInput {
  sessions: SlackSessionSummaryJson[]
  now: number
  limit: number | null
  current: string | null
}

export interface SlackResolveSessionChoiceInput {
  sessions: SlackSessionSummaryJson[]
  arg: string
}

export interface SlackCommandJson {
  valid: boolean
  name: string
  args: string
}

export interface SessionChoiceJson {
  kind: "session" | "error"
  index: number
  message: string
}

export interface NativeExecutionSummaryJson {
  state: "pending" | "not_started" | "measured"
  starts: number | null
  activeMs: number | null
  costUSD: number | null
}

export interface InspectionRequestJson {
  ok: boolean
  path: string
  operation: string
}

export interface AutomationAdviceEntryJson {
  key: string
  reason: string
  next: string
}

export interface PatchRevisionJson {
  base: string
  commit: string
  tree: string
}

export interface PatchParseJson {
  code: number
  base: string
  commit: string
  tree: string
  diff_offset: number
}

export interface WorkspaceProfileJson {
  schemaVersion: number
  profileID: string
  revision: number
  retention: "persistent" | "disposable"
  name: string | null
  status: "active" | "discarding"
}

export interface WorkspaceProfileParseJson {
  ok: boolean
  error: string
  profile: WorkspaceProfileJson
}

export interface WorkspaceDiscardJson {
  schemaVersion: number
  requestID: string
  expectedProfileID: string
  expectedRevision: number
  status: "prepared" | "pending" | "complete"
  createdAt: number
  completedAt: number | null
}

export interface WorkspaceDiscardParseJson {
  ok: boolean
  error: string
  record: WorkspaceDiscardJson
}

export interface WorkspaceDiscardAliasJson extends WorkspaceDiscardJson {
  canonicalRequestID: string
}

export interface WorkspaceDiscardAliasParseJson {
  ok: boolean
  error: string
  record: WorkspaceDiscardAliasJson
}

export interface WorkspaceControlEventJson {
  schemaVersion: number
  eventID: string
  at: number
}

export interface WorkspaceControlEventParseJson {
  ok: boolean
  error: string
  event: WorkspaceControlEventJson
}

export type ConversationPhaseJson = "idle" | "admitting" | "running" | "settling" | "queued"

export interface AllowedFromJson {
  idle: ConversationPhaseJson[]
  admitting: ConversationPhaseJson[]
  running: ConversationPhaseJson[]
  settling: ConversationPhaseJson[]
  queued: ConversationPhaseJson[]
}

export interface FeedbackReportJson {
  present: boolean
  category: string
  title: string
  description: string
}

export interface EmailFromJson {
  ok: boolean
  error: string
  address: string
  name: string
}

export interface EmailLinkJson {
  ok: boolean
  error: string
  url: string
}

export interface EmailMessageJson {
  ok: boolean
  error: string
  to: string
  subject: string
  text: string
  html: string
}

export interface DecisionProbabilityJson {
  key: string
  value: number
}

export interface DecisionAnswerJson {
  id: string
  type: string
  probability: number
  choice: string
  confidence: number
  probabilities: DecisionProbabilityJson[]
}

export interface DecisionResultJson {
  ok: boolean
  error: string
  answers: DecisionAnswerJson[]
  model: string | null
  inputTokens: number | null
}

export interface MemoryVerdictJson {
  present: boolean
  decision: string
  hasProbability: boolean
  probability: number
  hasScope: boolean
  scope: string
  hasScopeConfidence: boolean
  scopeConfidence: number
}

export interface ImageModelCheckJson {
  status: "compatible" | "unknown" | "unsupported"
  modelIndex: number
  suggestionIndices: number[]
}

export interface JobPayloadJson {
  epoch: number | null
  idleID: string | null
  claimID: string | null
  admissionID: string | null
  queueID: string | null
  reservationID: string | null
  reservationDate: string | null
  sessionID: string | null
  runtimeGeneration: string | null
  automationRuleID: string | null
  automationRevision: number | null
  dueAt: number | null
  reason: string | null
}

export interface JobDescriptorJson {
  id: string
  fn: string
}

export interface ComparisonProfileJson {
  ok: boolean
  profile: string
}

export interface BaselineComparisonJson {
  baseRequestID: string
  headRequestID: string
}

export interface CompareRetainedJson {
  baselineChecks: "recorded" | "not_run"
  baselineComparisons: BaselineComparisonJson[]
}

export interface ThreadRequestJson {
  valid: boolean
  action: string
  channel: string
  threadTs: string
}

export interface CheckedTextJson {
  ok: boolean
  error: string
  text: string
}

export interface ScopeUserJson {
  ok: boolean
  error: string
  user: string
}

export interface MemoryUsageOutJson {
  ok: boolean
  error: string
  used: number
  cap: number
}

export interface MemoryCheckOutJson {
  ok: boolean
  error: string
  used: number
  cap: number
}

export interface MemoryActionJson {
  expectedId: string | null
  valid: boolean
  action: string
  scope: string
  text: string
  user: string | null
  by: string | null
  index: number | null
}

export interface WorkspaceRevisionResultJson {
  ok: boolean
  error: string
  bindingID: string
  base: string
  commit: string
  tree: string
  remoteHead: string | null
}

export interface ReviewChangesResultJson {
  ok: boolean
  error: string
  base: string
  commit: string
  tree: string
  totalFiles: number
  files: { path: string; status: string; category: string }[]
}

export interface WorkTurnLinkJson {
  conversation: string
  turnID: string
}

export type ObjectiveEvidenceFactJson =
  | { id: string; kind: "output"; revision: string }
  | { id: string; kind: "input"; revision: string | null }

export interface ObjectiveEvidenceRevisionJson {
  id: string
  revision: string
}

export interface ObjectiveEvidenceReceiptJson {
  id: string
  output: ObjectiveEvidenceRevisionJson
  builtFrom: ObjectiveEvidenceRevisionJson[]
  source: "declared" | "observed" | "verified" | "unknown"
}

export interface ObjectiveEvidenceOutputJson {
  id: string
  revision: string
  receiptID: string | null
  source: "declared" | "observed" | "verified" | "unknown"
  status: "current" | "stale" | "unknown"
  reason: "matched" | "input_changed" | "input_missing" | "input_uncovered" |
    "output_uncovered" | "output_changed" | "unverified"
  path: string[]
  causeReceiptID: string | null
  expectedRevision: string | null
  actualRevision: string | null
}

export interface ObjectiveEvidenceReportJson {
  schemaVersion: 1
  facts: ObjectiveEvidenceFactJson[]
  history: ObjectiveEvidenceReceiptJson[]
  outputs: ObjectiveEvidenceOutputJson[]
}

export interface ObjectiveEvidenceResultJson {
  ok: boolean
  error: string
  report: ObjectiveEvidenceReportJson | null
}

export type PublicationErrorCode = "INVALID_PUBLICATION" | "GITHUB_UNAVAILABLE"

export interface PublicationRequestParseJson {
  ok: boolean
  code: PublicationErrorCode | ""
  message: string
  requestID?: string
  revision?: {
    bindingID: string
    base: string
    commit: string
    tree: string
    remoteHead: string | null
  }
  title?: string
  body?: string
}

export interface RepositoryIdentityJson {
  ok: boolean
  code: PublicationErrorCode | ""
  message: string
  owner: string
  repo: string
}

export interface MatchingBranchJson {
  ok: boolean
  code: PublicationErrorCode | ""
  message: string
  present: boolean
  sha: string
}

export interface PublicationPullJson {
  ok: boolean
  code: PublicationErrorCode | ""
  message: string
  number: number
  url: string
  draft: boolean
}

export interface WorkspaceRepositoryEnvelopeJson<T> {
  ok: boolean
  code: string
  message: string
  value: T | null
}

export interface WorkspaceRepositorySelectionJson {
  repository: string
  baseBranch: string
  workingBranch: string
  expectedBaseCommit?: string
}

export interface WorkspaceRepositoryBindingJson extends WorkspaceRepositorySelectionJson {
  schemaVersion: 1
  bindingID: string
  status: "pending" | "bound"
  baseCommit: string | null
}

export interface WorkspaceRepositoryImportIdentityJson {
  schemaVersion: 1
  bindingID: string
  revisionID: string
  commit: string
  tree: string
  snapshotSHA256: string
}

export interface WorkspaceRepositoryBranchReferenceJson {
  bindingID: string
  workingBranch: string
}

export interface ReviewSummaryOutJson {
  ok: boolean
  error: string
  text: string
}

export interface SlackFormButtonJson {
  text: string
  value: string
  style?: "primary" | "danger"
}

export type SlackFormParseJson =
  | { ok: true; answer: Record<string, unknown> }
  | { ok: false; error: string }

export interface PermissionRuleJson {
  action: string
  resource: string
  effect: "allow" | "ask" | "deny"
}

export interface ReviewEvidenceEnvelopeJson<T> {
  ok: boolean
  error: string
  value: T
}

export interface TenantAgentRefJson {
  tenantID: string
  agentID: string
}

export interface AgentSelectionJson {
  agents: TenantAgentRefJson[]
  rejected: number
}

export interface TenantRoleDecisionJson {
  allowed: boolean
  status: number
  error: string
}

export interface ChannelResolutionJson {
  state: "legacy" | "resolved" | "unbound" | "invalid" | "unavailable"
  agent: TenantAgentRefJson | null
  reason: string
}

export interface WorkspaceCheckEnvelopeJson<T> {
  ok: boolean
  code: string
  message: string
  value: T | null
}

export interface WorkspaceCheckResultJson<T> {
  ok: boolean
  code: string
  error: string
  value: T | null
}

export interface RecoveryEnvelopeJson<T> {
  ok: boolean
  code: string
  message: string
  value: T | null
}

export interface RecoveryQueueSummaryJson {
  depth: number
  head: null | {
    id: string
    source: string
    enqueuedAt: number
    attempts: number
    nextAttemptAt: number | null
    lastError: string | null
  }
}

export interface RecoveryClassificationJson {
  kind: string
  blockers: string[]
  actions: string[]
}

export interface ValueEnvelopeJson<T> {
  ok: boolean
  value?: T
  error?: string
}

export interface MemoryShadowRecordJson {
  at: number
  /** Which provider answered: the configured model, or the offline rules baseline. */
  source: "model" | "rules"
  decision: "accept" | "reject" | "absent"
  probability?: number
  scope?: string
  scopeConfidence?: number
  model?: string
  inputTokens?: number
  latencyMs: number
  /** Present when the model failed and the rules baseline answered instead. */
  error?: string
}
