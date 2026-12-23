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
