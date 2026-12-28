import assert from "node:assert/strict"
import { canonicalJson, canonicalRecordsText } from "../src/accountability/canonical"
import { exportAccountabilityBundle } from "../src/accountability/export"
import { readConversationAccountabilitySource, type ConversationReadStorage } from "../src/accountability/sources"
import { verifyAccountabilityBundle } from "../src/accountability/verify"
import { isRetainedPublicationMetadata } from "../src/conversation/workspace-publish"
import type { ConversationState } from "../src/state"
import { accountabilityFixture, ACCOUNTABILITY_EXPORT_ID, ACCOUNTABILITY_GENERATED_AT } from "./accountability-fixture"

export function checkEvidence(includePrevious: boolean) {
  const fixture = accountabilityFixture()
  const { intent, execution } = fixture.conversation.checks?.[0] ?? {}
  const latest = fixture.conversation.publications?.[0]
  const policy = fixture.settings.policy
  assert(intent?.source)
  assert(execution?.receipt)
  assert(execution.logs)
  assert(execution.completedAt !== null)
  assert(latest)
  assert(policy)
  // Distinguish the tree from the commit and the publication ID from the check ID.
  const tree = "c".repeat(40)
  intent.source.treeOID = tree
  execution.receipt.treeOID = tree
  latest.requestID = "88888888-8888-4888-8888-888888888888"
  const { binding, commitOID: commit } = intent
  assert.equal(latest.commit, commit)
  const revision = { bindingID: binding.bindingID, base: binding.baseCommit, commit, tree, remoteHead: null }
  const input = { requestID: latest.requestID, revision, body: "CANARY_DRAFT_BODY" }
  // An older journal copy must neither replace nor duplicate the latest receipt.
  const journal = [{ stage: "completed", input, binding, receipt: { ...latest, publishedAt: latest.publishedAt - 1 } }]
  const publications = [latest]
  if (includePrevious) {
    const requestID = "99999999-9999-4999-8999-999999999999"
    const previous = {
      ...latest, requestID, commit: "e".repeat(40), publishedAt: latest.publishedAt - 1000,
      pullRequest: { number: 41, url: latest.repository + "/pull/41", draft: true },
    }
    const previousRevision = { ...revision, commit: previous.commit, tree: "f".repeat(40) }
    journal.push({ stage: "completed", input: { ...input, requestID, revision: previousRevision }, binding, receipt: previous })
    publications.push(previous)
  }
  assert(isRetainedPublicationMetadata("workspacePublicationJournal", journal))
  return {
    intent, execution, latest, journal, publications, tree, policy,
    receipt: execution.receipt, logKey: execution.logs.key, completedAt: execution.completedAt,
  }
}

export function checkParityRows() {
  const { intent, execution, latest, journal } = checkEvidence(true)
  return new Map<string, unknown>([
    ["state", { phase: "idle", pending: {}, seen: [], workspaceRepository: intent.binding }],
    ["workspaceCheck:" + intent.requestID, intent],
    ["workspaceCheckExecution:" + execution.requestID, execution],
    ["workspacePublication", latest],
    ["workspacePublicationJournal", journal],
  ])
}

export async function verifyCheckParity(storage: ConversationReadStorage) {
  const { intent, execution, publications, latest, tree, policy, logKey, receipt } = checkEvidence(true)
  const scope = { ...accountabilityFixture().scope, contentMode: "metadata" as const }
  const now = Date.parse(ACCOUNTABILITY_GENERATED_AT)
  const input = {
    scope, now, generatedAt: ACCOUNTABILITY_GENERATED_AT, exportID: ACCOUNTABILITY_EXPORT_ID,
    settings: { policy, usageRows: [], usageSources: [], retirements: [], reconciliations: [] },
  }
  const state = await storage.get<ConversationState>("state")
  assert(state)
  const conversation = await readConversationAccountabilitySource(storage, state, {
    now, accountingConversationID: scope.accountingConversationID,
  })
  const actual = await exportAccountabilityBundle({ ...input, conversation })
  const verified = await verifyAccountabilityBundle(actual, {
    expected: scope, canaries: ["CANARY_", "--no-env-file", logKey, ...publications.map(row => row.pullRequest.url)],
  })
  assert(verified.ok)

  // Derive the same expected logical snapshot for both hosts without reading the seeded rows.
  const expected = await exportAccountabilityBundle({
    ...input,
    conversation: {
      state: { phase: "idle", pending: {}, seen: [], workspaceRepository: intent.binding },
      checks: [{ intent, execution }], publications, decisionReceipts: [], reviewEvidence: [],
    },
  })
  assert.equal(canonicalRecordsText(actual.records), canonicalRecordsText(expected.records))
  assert.equal(canonicalJson(actual.bundle), canonicalJson(expected.bundle))
  assert(actual.bundle.complete)
  const checks = actual.records.filter(row => row.kind === "evidence.check")
  assert.equal(checks.length, 1)
  const check = checks[0]?.payload
  assert(check)
  assert.equal(check.requestID, intent.requestID)
  assert.equal(check.commit, intent.commitOID)
  assert.equal(check.tree, tree)
  assert.equal(check.argv, null)
  assert.equal(check.execution?.outcome, "passed")
  assert.deepEqual(check.execution?.logs, receipt.logs)
  const drafts = actual.records.filter(row => row.kind === "publication.receipt")
  assert.equal(drafts.length, 2)
  assert.deepEqual(drafts.map(row => row.payload.requestID), [...publications].reverse().map(row => row.requestID))
  assert.equal(drafts[1]?.payload.publishedAt, new Date(latest.publishedAt).toISOString())
  for (const draft of drafts) {
    assert(draft.payload.pullRequest.draft)
    assert.equal(draft.payload.pullRequest.url, null)
  }
  return canonicalJson(actual)
}
