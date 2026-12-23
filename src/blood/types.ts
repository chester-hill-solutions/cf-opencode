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
