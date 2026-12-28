import assert from "node:assert/strict"
import { isDeepStrictEqual } from "node:util"
import { canonicalJson, canonicalRecordsText } from "../src/accountability/canonical"
import { exportAccountabilityBundle } from "../src/accountability/export"
import type { AccountabilityEnvelope } from "../src/accountability/schema"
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

export const executionGap = "check_executions_unavailable"
export const publicationGap = "publication_unavailable"
export type CheckGap = typeof executionGap | typeof publicationGap

// Inject one outage at the reader boundary. Every other read uses the host's actual storage.
export function checkReadProbe(storage: ConversationReadStorage, latest: ReturnType<typeof checkEvidence>["latest"], gap?: CheckGap) {
  let failures = 0
  const publicationReads: string[] = []
  const reader: ConversationReadStorage = {
    async get<T>(name: string) {
      if (name === "workspacePublicationJournal") {
        publicationReads.push("journal")
        if (gap === publicationGap) {
          failures++
          throw new Error("CANARY_JOURNAL_READ_FAILURE")
        }
      }
      const value = await storage.get<T>(name)
      if (name === "workspacePublication") publicationReads.push(isDeepStrictEqual(value, latest) ? "latest" : "unexpected")
      return value
    },
    async list<T>(options?: { prefix?: string; limit?: number }) {
      if (gap === executionGap && options?.prefix === "workspaceCheckExecution:") {
        failures++
        throw new Error("CANARY_EXECUTION_READ_FAILURE")
      }
      return storage.list<T>(options)
    },
  }
  return { reader, publicationReads, get failures() { return failures } }
}

function assertCheckEvidence(actual: AccountabilityEnvelope, data: ReturnType<typeof checkEvidence>, gap?: CheckGap) {
  const { intent, tree, receipt } = data
  const checks = actual.records.filter(row => row.kind === "evidence.check")
  assert.equal(checks.length, 1)
  const check = checks[0]?.payload
  assert(check)
  assert.equal(check.requestID, intent.requestID)
  assert.equal(check.bindingID, intent.expectedBindingID)
  assert.equal(check.status, "exported")
  assert.equal(check.commit, intent.commitOID)
  assert.equal(check.tree, tree)
  assert.equal(check.sourceSHA256, receipt.sourceSHA256)
  assert.equal(check.argv, null)
  if (gap === executionGap) {
    assert.equal(check.execution, null)
    assert.equal(checks[0]?.recordedAt, null)
    assert.equal(checks[0]?.occurredAt, new Date(intent.createdAt).toISOString())
  } else {
    assert.equal(check.execution?.outcome, "passed")
    assert.deepEqual(check.execution?.logs, receipt.logs)
  }
}

function assertDrafts(actual: AccountabilityEnvelope, data: ReturnType<typeof checkEvidence>, gap?: CheckGap) {
  const drafts = actual.records.filter(row => row.kind === "publication.receipt")
  if (gap === publicationGap) {
    assert.deepEqual(drafts, [])
    return
  }
  assert.equal(drafts.length, 2)
  assert.deepEqual(drafts.map(row => row.payload.requestID), [...data.publications].reverse().map(row => row.requestID))
  assert.equal(drafts[1]?.payload.publishedAt, new Date(data.latest.publishedAt).toISOString())
  for (const draft of drafts) {
    assert(draft.payload.pullRequest.draft)
    assert.equal(draft.payload.pullRequest.url, null)
  }
}

export async function verifyCheckParity(storage: ConversationReadStorage, gap?: CheckGap) {
  const data = checkEvidence(true)
  const { intent, execution, publications, latest, policy, logKey } = data
  const scope = { ...accountabilityFixture().scope, contentMode: "metadata" as const }
  const now = Date.parse(ACCOUNTABILITY_GENERATED_AT)
  const input = {
    scope, now, generatedAt: ACCOUNTABILITY_GENERATED_AT, exportID: ACCOUNTABILITY_EXPORT_ID,
    settings: { policy, usageRows: [], usageSources: [], retirements: [], reconciliations: [] },
  }
  const state = await storage.get<ConversationState>("state")
  assert(state)
  const probe = checkReadProbe(storage, latest, gap)
  const reader = new Proxy(storage, {
    get(target, key) {
      if (key === "get" || key === "list") return probe.reader[key]
      return Reflect.get(target, key)
    },
  })
  const conversation = await readConversationAccountabilitySource(reader, state, {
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
      checks: [gap === executionGap ? { intent } : { intent, execution }],
      publications: gap === publicationGap ? [] : publications, decisionReceipts: [], reviewEvidence: [],
      ...(gap ? { unavailable: [{ source: "conversation" as const, reasonCode: gap }] } : {}),
    },
  })
  assert.equal(canonicalRecordsText(actual.records), canonicalRecordsText(expected.records))
  assert.equal(canonicalJson(actual.bundle), canonicalJson(expected.bundle))
  assert.equal(probe.failures, gap ? 1 : 0)
  assert.deepEqual(probe.publicationReads, ["latest", "journal"])
  assert.deepEqual(conversation.publications, gap === publicationGap ? [] : publications)
  assert.equal(actual.bundle.complete, !gap)
  assert.deepEqual(actual.bundle.gaps, gap ? [{
    source: "conversation", kind: "source_unavailable", reasonCode: gap, from: null, to: null,
  }] : [])
  const source = actual.bundle.sources.find(row => row.source === "conversation")
  assert(source)
  assert.equal(source.status, gap ? "partial" : "ok")
  assert.deepEqual(source.gapCodes, gap ? [gap] : [])
  assertCheckEvidence(actual, data, gap)
  assertDrafts(actual, data, gap)
  return { envelope: actual, canonical: canonicalJson(actual) }
}

type CheckExport = Awaited<ReturnType<typeof verifyCheckParity>>

export function verifyCheckRecovery(gap: CheckGap, prior: CheckExport, reopened: CheckExport) {
  assert.equal(canonicalJson(prior.envelope), prior.canonical)
  assert.equal(prior.envelope.bundle.complete, false)
  assert(reopened.envelope.bundle.complete)
  const retained = gap === executionGap ? "publication.receipt" : "evidence.check"
  const records = (result: CheckExport) => result.envelope.records.filter(row => row.kind === retained)
  assert.deepEqual(records(reopened), records(prior))
}
