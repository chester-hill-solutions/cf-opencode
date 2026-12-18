import type { AccountabilityExportInput } from "../src/accountability/sources"
import type { WorkspaceCheckIntent, WorkspaceCheckLocalReceipt } from "../src/workspace-check"
import type { WorkspaceCheckExecution } from "../src/workspace-check-dispatch"
import type { ReviewEvidenceRecord } from "../src/workspace-review-evidence"
import type { OperatorReconciliationReceipt } from "../src/operator-reconciliation"
import { defaultSettings } from "../src/settings"

export const ACCOUNTABILITY_T0 = Date.UTC(2026, 11, 18, 12, 0, 0)
export const ACCOUNTABILITY_TENANT = "tenant-a"
export const ACCOUNTABILITY_AGENT = "agent-a"
export const ACCOUNTABILITY_CONVERSATION_KEY = "tenant:tenant-a:agent:agent-a:C1:thread-1"
export const ACCOUNTABILITY_ID = "accounting-conversation-1"
export const ACCOUNTABILITY_BINDING = "11111111-1111-4111-8111-111111111111"
export const ACCOUNTABILITY_CHECK_ID = "22222222-2222-4222-8222-222222222222"
export const ACCOUNTABILITY_EXPORT_ID = "00000000-0000-4000-8000-000000000001"
export const ACCOUNTABILITY_GENERATED_AT = "2026-12-18T12:05:00.000Z"
export const ACCOUNTABILITY_CANARIES = [
  "CANARY_PROMPT_TEXT",
  "CANARY_REPLY_TEXT",
  "CANARY_ERROR_TEXT",
  "CANARY_SETTLEMENT_REASON",
  "CANARY_ARGV_PATH",
  "CANARY_EVIDENCE_REFERENCE",
  "CANARY_APPROVAL_REFERENCE",
  "CANARY_OPERATOR_ID",
  "CANARY_DIGEST",
  "CANARY_BROWSER_CREATOR",
  "CANARY_INSPECTION_PATH",
  "CANARY_SLACK_TEXT",
  "CANARY_LOG_BODY",
  "CANARY_SECRET_TOKEN_value",
  "github_pat_CANARYCANARYCANARY1234567890",
] as const

const binding = {
  schemaVersion: 1 as const,
  bindingID: ACCOUNTABILITY_BINDING,
  repository: "https://github.com/example/repo",
  baseBranch: "main",
  workingBranch: "work/accountability",
  status: "bound" as const,
  baseCommit: "a".repeat(40),
}

const checkIntent: WorkspaceCheckIntent = {
  schemaVersion: 1,
  mode: "committed_only",
  requestID: ACCOUNTABILITY_CHECK_ID,
  expectedBindingID: ACCOUNTABILITY_BINDING,
  commitOID: "b".repeat(40),
  argv: ["bun", "--no-env-file", "test", "CANARY_ARGV_PATH"],
  imageID: "sha256:" + "c".repeat(64),
  timeoutMs: 60_000,
  binding,
  status: "exported",
  checksNotRun: true,
  createdAt: ACCOUNTABILITY_T0 + 100,
  source: { treeOID: "b".repeat(40), sourceSHA256: "d".repeat(64) },
  worktreeChanges: "unverified",
}

const checkReceipt: WorkspaceCheckLocalReceipt = {
  schemaVersion: 1,
  mode: "committed_only",
  provenance: "local_operator",
  request: {
    requestID: ACCOUNTABILITY_CHECK_ID, expectedBindingID: ACCOUNTABILITY_BINDING, commitOID: "b".repeat(40),
    argv: checkIntent.argv, imageID: checkIntent.imageID, timeoutMs: 60_000,
  },
  binding,
  treeOID: "b".repeat(40),
  sourceSHA256: "d".repeat(64),
  platform: "linux/amd64",
  startedAt: ACCOUNTABILITY_T0 + 200,
  finishedAt: ACCOUNTABILITY_T0 + 1200,
  outcome: "passed",
  exitCode: 0,
  cleanupConfirmed: true,
  freshness: { before: "matched", after: "matched" },
  worktreeChanges: "unverified",
  baselineChecks: "not_run",
  testOrConfigChanges: "not_evaluated",
  logs: {
    stdout: { sha256: "e".repeat(64), bytes: 120, capturedBytes: 120, truncated: false },
    stderr: { sha256: "f".repeat(64), bytes: 0, capturedBytes: 0, truncated: false },
  },
}

const checkExecution: WorkspaceCheckExecution = {
  schemaVersion: 1,
  requestID: ACCOUNTABILITY_CHECK_ID,
  status: "completed",
  queuedAt: ACCOUNTABILITY_T0 + 150,
  target: null,
  attempt: { attemptID: "33333333-3333-4333-8333-333333333333", collectorID: "44444444-4444-4444-8444-444444444444",
    claimRequestID: "55555555-5555-4555-8555-555555555555", claimedAt: ACCOUNTABILITY_T0 + 180 },
  receipt: checkReceipt,
  completedAt: ACCOUNTABILITY_T0 + 1300,
  completionSHA256: "a".repeat(64),
  cleanupReconciledAt: null,
  logs: { key: "workspaces/example/checks/source.json", sha256: "a".repeat(64) },
  notification: { status: "not_requested", attempts: 0, nextAttemptAt: 0 },
}

const reviewEvidence: ReviewEvidenceRecord = {
  schemaVersion: 2,
  requestID: ACCOUNTABILITY_CHECK_ID,
  repository: "https://github.com/example/repo",
  branch: "work/accountability",
  baseBranch: "main",
  base: "a".repeat(40),
  commit: "b".repeat(40),
  tree: "b".repeat(40),
  pullRequest: { number: 42, url: "https://github.com/example/repo/pull/42", draft: true },
  publishedAt: ACCOUNTABILITY_T0 + 2000,
  checksState: "available",
  checks: [{
    requestID: ACCOUNTABILITY_CHECK_ID, argv: ["bun", "--no-env-file", "test", "CANARY_ARGV_PATH"],
    status: "completed", outcome: "passed", exitCode: 0, finishedAt: ACCOUNTABILITY_T0 + 1200,
    provenance: "local_operator", cleanup: "confirmed",
  }],
  delivery: "delivered",
  failureReason: null,
  commentID: 77,
  commentURL: "https://github.com/example/repo/pull/42#issuecomment-77",
  attempts: 1,
  updatedAt: ACCOUNTABILITY_T0 + 2100,
}

const reconciliation = {
  receiptID: "66666666-6666-4666-8666-666666666666",
  conversationID: ACCOUNTABILITY_ID,
  sessionID: "ses_1",
  reservationID: "res-1",
  originDate: "2026-12-18",
  usageDate: null,
  expectedLedgerSnapshotID: "a".repeat(64),
  expectedLocalSnapshotID: "b".repeat(64),
  quiescence: {
    sessionID: "ses_1", runtimeGeneration: "gen-1", contextDigest: "c".repeat(64),
    waited: true as const, inboxEmpty: true as const, permissionsEmpty: true as const, formsEmpty: true as const,
  },
  quiescenceDigest: "d".repeat(64),
  kind: "acknowledged_unknown" as const,
  actualCostUSD: null,
  input: null,
  output: null,
  acceptUnknownRisk: true as const,
  evidenceReference: "CANARY_EVIDENCE_REFERENCE CANARY_SECRET_TOKEN_value",
  evidenceSHA256: "e".repeat(64),
  operator: "CANARY_OPERATOR_ID github_pat_CANARYCANARYCANARY1234567890",
  approvalReference: "CANARY_APPROVAL_REFERENCE CANARY_SECRET_TOKEN_value",
  requestDigest: "f".repeat(64),
  createdAt: ACCOUNTABILITY_T0 + 3000,
} as OperatorReconciliationReceipt

export function accountabilityFixture(): AccountabilityExportInput {
  const fixture = buildAccountabilityFixture()
  return structuredClone(fixture)
}

function buildAccountabilityFixture(): AccountabilityExportInput {
  const policy = {
    ...defaultSettings({}),
    version: 7,
    updatedAt: ACCOUNTABILITY_T0,
    model: "provider/model",
    dailyBudgetUSD: 5,
    maxContainers: 2,
    pollSeconds: 3,
    streaming: false,
    permissions: { allow: ["git status *"], ask: ["git push *"], deny: ["rm -rf *"] },
    internet: { mode: "filtered" as const, hosts: ["api.example.com"] },
  }
  return {
    scope: {
      tenantID: ACCOUNTABILITY_TENANT,
      agentID: ACCOUNTABILITY_AGENT,
      conversationKey: ACCOUNTABILITY_CONVERSATION_KEY,
      accountingConversationID: ACCOUNTABILITY_ID,
      contentMode: "decisions",
    },
    exportID: ACCOUNTABILITY_EXPORT_ID,
    generatedAt: ACCOUNTABILITY_GENERATED_AT,
    now: ACCOUNTABILITY_T0 + 300_000,
    conversation: {
      state: {
        phase: "idle",
        turnID: "turn_1",
        sessionID: "ses_1",
        settingsVersion: 7,
        pending: {},
        seen: [],
        lastReply: "CANARY_REPLY_TEXT CANARY_SECRET_TOKEN_value",
        lastSlackReply: "CANARY_SLACK_TEXT github_pat_CANARYCANARYCANARY1234567890",
        lastTurnError: "CANARY_ERROR_TEXT CANARY_SECRET_TOKEN_value github_pat_CANARYCANARYCANARY1234567890",
        reportedError: "CANARY_LOG_BODY CANARY_SECRET_TOKEN_value",
        queue: [{ id: "queue-1", enqueuedAt: ACCOUNTABILITY_T0, source: "http", text: "CANARY_PROMPT_TEXT CANARY_SECRET_TOKEN_value", attempts: 0 }],
        settlementError: "CANARY_SETTLEMENT_REASON github_pat_CANARYCANARYCANARY1234567890",
        settlementProgress: { pausedAt: ACCOUNTABILITY_T0, lastAttemptAt: ACCOUNTABILITY_T0 + 500, attempts: 2, nextRetryAt: ACCOUNTABILITY_T0 + 1000 },
        budgetReservation: { reservationID: "res-1", date: "2026-12-18", dispatched: true },
        operatorReconciliation: {
          receiptID: "66666666-6666-4666-8666-666666666666", reservationID: "res-1",
          kind: "acknowledged_unknown", createdAt: ACCOUNTABILITY_T0 + 3000, usageDate: null, actualCostUSD: null,
        },
        workspaceRepository: binding,
        workspaceRepositoryImport: {
          schemaVersion: 1, bindingID: ACCOUNTABILITY_BINDING, revisionID: "77777777-7777-4777-8777-777777777777",
          commit: "b".repeat(40), tree: "b".repeat(40), snapshotSHA256: "a".repeat(64),
        },
        turns: [
          {
            id: "turn_1", state: "completed", acceptedAt: ACCOUNTABILITY_T0, startedAt: ACCOUNTABILITY_T0 + 100,
            finishedAt: ACCOUNTABILITY_T0 + 2000, sessionID: "ses_1", delivery: "queue",
            digest: "CANARY_DIGEST CANARY_SECRET_TOKEN_value", browserCreator: "CANARY_BROWSER_CREATOR github_pat_CANARYCANARYCANARY1234567890",
            requestedModel: "provider/model", appliedModel: "provider/model",
            configuration: { settingsVersion: 7 }, reservationID: "res-1",
            cancellation: { requested: false, observedStop: false, settled: true },
            recovery: { available: true, fromTurnID: "turn_0", verifiedAt: ACCOUNTABILITY_T0 + 150, restored: false },
            repositoryInspection: {
              bindingID: ACCOUNTABILITY_BINDING, sessionID: "ses_1", grantedAt: ACCOUNTABILITY_T0 + 120,
              expiresAt: ACCOUNTABILITY_T0 + 1_900_000,
              uses: [{ requestID: "read-1", path: "CANARY_INSPECTION_PATH CANARY_SECRET_TOKEN_value", operation: "read",
                authorizedAt: ACCOUNTABILITY_T0 + 130, acknowledgedAt: ACCOUNTABILITY_T0 + 140 }],
            },
          },
          {
            id: "turn_old", state: "failed", acceptedAt: ACCOUNTABILITY_T0 - 10 * 86_400_000,
            delivery: "queue", digest: "old-digest", failureReason: "execution_failed",
          },
        ],
      },
      decisionReceipts: [{
        schemaVersion: 1, receiptID: "pd_" + "a".repeat(32), conversationID: ACCOUNTABILITY_ID,
        requestID: "req-1", turnID: "turn_1", sessionID: "ses_1", decision: "allow_once", outcome: "sent",
        reasonCode: "operator_allow_once", action: "shell", actor: { kind: "session", id: null },
        route: "browser", policyRevision: { settingsVersion: 7, policyDigest: null }, decidedAt: ACCOUNTABILITY_T0 + 400,
      }],
      checks: [{ intent: checkIntent, execution: checkExecution }],
      publications: [{
        schemaVersion: 1, requestID: ACCOUNTABILITY_CHECK_ID, repository: "https://github.com/example/repo",
        branch: "work/accountability", baseBranch: "main", commit: "b".repeat(40),
        pullRequest: { number: 42, url: "https://github.com/example/repo/pull/42", draft: true },
        publishedAt: ACCOUNTABILITY_T0 + 2000,
      }],
      reviewEvidence: [reviewEvidence],
      objectiveLinks: [{ objectiveID: "77777777-7777-4777-8777-777777777777", revision: 2, verdict: "accepted" }],
    },
    settings: {
      policy,
      usageRows: [
        { date: "2026-12-18", conversationID: ACCOUNTABILITY_ID, row: { costUSD: 1.25, input: 100, output: 200, sourced: true, updatedAt: ACCOUNTABILITY_T0 + 2500 } },
        { date: "2026-12-17", conversationID: ACCOUNTABILITY_ID, row: { input: 10, output: 20, updatedAt: ACCOUNTABILITY_T0 + 2400 } },
      ],
      usageSources: [
        { conversationID: ACCOUNTABILITY_ID, sessionID: "ses_1", sourceID: "source-1", row: {
          date: "2026-12-18", costUSD: 1.25, input: 100, output: 200, sourceKind: "native",
          assistantMessageID: "msg-1", seq: 1, updatedAt: ACCOUNTABILITY_T0 + 2500,
        } },
      ],
      hold: { conversationID: ACCOUNTABILITY_ID, reservationID: "res-1", date: "2026-12-18", costUSD: 0.5 },
      retirements: [{ conversationID: ACCOUNTABILITY_ID, reservationID: "res-old", date: "2026-12-17", reason: "released", retiredAt: ACCOUNTABILITY_T0 - 1000, released: true }],
      cutover: {
        conversationID: ACCOUNTABILITY_ID, cutoverID: "cut-1", sessionID: "ses_0", throughSeq: 3, expectedSnapshotID: "snap-1",
        openingBalances: [{ date: "2026-12-17", costUSD: 0.1, input: 1, output: 2 }],
        createdAt: ACCOUNTABILITY_T0 - 2000, historicalUsageUnreconciled: true,
      },
      reconciliations: [reconciliation],
    },
  }
}
