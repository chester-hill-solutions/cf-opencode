import { isDeepStrictEqual } from "node:util"
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test"
import { assert, expect, it, vi } from "vitest"
import { canonicalJson } from "../src/accountability/canonical"
import { exportAccountabilityBundle } from "../src/accountability/export"
import { readConversationAccountabilitySource } from "../src/accountability/sources"
import { verifyAccountabilityBundle } from "../src/accountability/verify"
import { isRetainedPublicationMetadata } from "../src/conversation/workspace-publish"
import { ConversationStore } from "../src/state"
import { accountabilityFixture, ACCOUNTABILITY_EXPORT_ID, ACCOUNTABILITY_GENERATED_AT } from "../tests/accountability-fixture"

const executionPrefix = "workspaceCheckExecution:"
const executionGap = "check_executions_unavailable"
const publicationGap = "publication_unavailable"
type Gap = typeof executionGap | typeof publicationGap
const iso = (time: number) => new Date(time).toISOString()

function evidence(gap: Gap) {
  const key = "tenant:tenant-a:agent:agent-a:C1:" + (gap === executionGap ? "check-recovery" : "publication-recovery")
  const conversation = () => env.CONVERSATION.getByName(key)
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
  expect(latest.commit).toBe(commit)
  const revision = { bindingID: binding.bindingID, base: binding.baseCommit, commit, tree, remoteHead: null }
  const input = { requestID: latest.requestID, revision, body: "CANARY_DRAFT_BODY" }
  // An older journal copy must neither replace nor duplicate the latest receipt.
  const journal = [{ stage: "completed", input, binding, receipt: { ...latest, publishedAt: latest.publishedAt - 1 } }]
  const publications = [latest]
  if (gap === publicationGap) {
    const requestID = "99999999-9999-4999-8999-999999999999"
    const previous = {
      ...latest, requestID, commit: "e".repeat(40), publishedAt: latest.publishedAt - 1000,
      pullRequest: { number: 41, url: latest.repository + "/pull/41", draft: true },
    }
    const previousRevision = { ...revision, commit: previous.commit, tree: "f".repeat(40) }
    journal.push({ stage: "completed", input: { ...input, requestID, revision: previousRevision }, binding, receipt: previous })
    publications.push(previous)
  }
  expect(isRetainedPublicationMetadata("workspacePublicationJournal", journal)).toBe(true)
  return {
    key, conversation, intent, execution, latest, journal, publications, tree, policy,
    receipt: execution.receipt, logKey: execution.logs.key, completedAt: execution.completedAt,
  }
}

type Evidence = ReturnType<typeof evidence>

async function snapshot(storage: DurableObjectStorage) {
  const table = storage.sql.exec("SELECT name FROM sqlite_master WHERE name = 'cf_agents_jobs'").toArray()
  const jobs = table.length ? storage.sql.exec("SELECT * FROM cf_agents_jobs ORDER BY id").toArray() : []
  return { rows: await storage.list(), alarm: await storage.getAlarm(), jobs }
}

async function readBundle(data: Evidence, gap?: Gap) {
  const { key, conversation } = data
  const accountingConversationID = conversation().id.toString()
  const scope = {
    tenantID: "tenant-a", agentID: "agent-a", conversationKey: key, accountingConversationID, contentMode: "metadata" as const,
  }
  const now = Date.parse(ACCOUNTABILITY_GENERATED_AT)
  const attempts: string[] = []
  function reject(effect: string): never {
    attempts.push(effect)
    throw new Error("Unexpected export effect")
  }
  let failures = 0
  const publicationReads: string[] = []
  const outbound = vi.spyOn(globalThis, "fetch").mockImplementation(() => reject("outbound"))
  try {
    const local = await runInDurableObject(conversation(), async (instance, { storage }) => {
      const reader = new Proxy(storage, {
        get(target, property) {
          if (property === "get") return async (name: string) => {
            if (name === "workspacePublicationJournal") publicationReads.push("journal")
            if (gap === publicationGap && name === "workspacePublicationJournal") {
              failures++
              throw new Error("CANARY_JOURNAL_READ_FAILURE")
            }
            const value = await target.get(name)
            if (name === "workspacePublication") publicationReads.push(isDeepStrictEqual(value, data.latest) ? "latest" : "unexpected")
            return value
          }
          if (property !== "list") return reject(String(property))
          return async (options?: { prefix?: string; limit?: number }) => {
            if (gap === executionGap && options?.prefix === executionPrefix) {
              failures++
              throw new Error("CANARY_EXECUTION_READ_FAILURE")
            }
            return target.list(options)
          }
        },
      })
      const prior = instance.transport
      instance.transport = () => reject("runtime")
      try {
        const state = await new ConversationStore(reader).get()
        return await readConversationAccountabilitySource(reader, state, { now, accountingConversationID })
      } finally {
        instance.transport = prior
      }
    })
    expect(failures).toBe(gap ? 1 : 0)
    expect(publicationReads).toEqual(["latest", "journal"])
    const publications = gap === publicationGap ? [] : data.publications
    expect(local.publications).toEqual(publications)
    expect(local.checks).toMatchObject([{ intent: data.intent }])
    if (gap === executionGap) expect(local.checks?.[0]?.execution).toBeUndefined()
    else expect(local.checks?.[0]?.execution).toMatchObject(data.execution)
    const envelope = await exportAccountabilityBundle({
      scope, conversation: local, now, exportID: gap ? ACCOUNTABILITY_EXPORT_ID : "00000000-0000-4000-8000-000000000002",
      settings: { policy: data.policy, usageRows: [], usageSources: [], retirements: [], reconciliations: [] },
    })
    const verified = await verifyAccountabilityBundle(envelope, {
      expected: scope, canaries: ["CANARY_", "--no-env-file", data.logKey, ...data.publications.map(row => row.pullRequest.url)],
    })
    expect(verified.ok).toBe(true)
    return { envelope, publications }
  } finally {
    outbound.mockRestore()
    expect(attempts).toEqual([])
  }
}

async function checkedExport(data: Evidence, gap?: Gap) {
  const { intent, receipt } = data
  const { envelope, publications } = await readBundle(data, gap)
  const { bundle, records } = envelope
  expect(bundle.complete).toBe(!gap)
  expect(bundle.gaps).toEqual(gap ? [{
    source: "conversation", kind: "source_unavailable", reasonCode: gap, from: null, to: null,
  }] : [])
  expect(bundle.sources.find(source => source.source === "conversation")).toMatchObject({
    status: gap ? "partial" : "ok", gapCodes: gap ? [gap] : [],
  })
  const fail = gap === executionGap
  const checks = records.filter(record => record.kind === "evidence.check")
  expect(checks).toMatchObject([{
    occurredAt: iso(fail ? intent.createdAt : receipt.finishedAt),
    recordedAt: fail ? null : iso(data.completedAt),
    payload: {
      requestID: intent.requestID, bindingID: intent.expectedBindingID, status: "exported", argv: null,
      commit: intent.commitOID, tree: data.tree, sourceSHA256: receipt.sourceSHA256,
      execution: fail ? null : {
        status: "completed", outcome: "passed", exitCode: 0, finishedAt: iso(receipt.finishedAt),
        provenance: "local_operator", cleanupConfirmed: true,
      },
    },
    redactions: [{ field: "payload.argv", class: "decision", omitted: true, rule: "mode_metadata_omits_decision_fields" }],
  }])
  if (!fail) expect(checks[0]?.payload.execution?.logs).toStrictEqual(receipt.logs)
  const published = records.filter(record => record.kind === "publication.receipt")
  expect(published).toHaveLength(publications.length)
  // The reader returns the latest first, while the bundle is chronological.
  expect(published).toMatchObject([...publications].reverse().map(row => ({
    payload: {
      requestID: row.requestID, commit: row.commit, publishedAt: iso(row.publishedAt),
      repository: row.repository, branch: row.branch, baseBranch: row.baseBranch,
      pullRequest: { number: row.pullRequest.number, draft: true, url: null },
    },
    redactions: [{ field: "payload.pullRequest.url", class: "decision", omitted: true, rule: "omit_urls_in_metadata" }],
  })))
  return envelope
}

async function verifyRecovery(gap: Gap) {
  const data = evidence(gap)
  const { conversation } = data
  const before = await runInDurableObject(conversation(), async (_, { storage }) => {
    await storage.put({
      state: { phase: "idle", pending: {}, seen: [], workspaceRepository: data.intent.binding },
      ["workspaceCheck:" + data.intent.requestID]: data.intent,
      [executionPrefix + data.execution.requestID]: data.execution,
      workspacePublication: data.latest, workspacePublicationJournal: data.journal,
    })
    await storage.setAlarm(Date.now() + 3_600_000)
    return snapshot(storage)
  })
  const unchanged = () => runInDurableObject(conversation(), async (_, { storage }) => {
    expect(isDeepStrictEqual(await snapshot(storage), before)).toBe(true)
  })
  const partial = await checkedExport(data, gap)
  const original = canonicalJson(partial)
  await unchanged()
  await evictDurableObject(conversation())
  await unchanged()
  const recovered = await checkedExport(data)
  if (gap === publicationGap) {
    expect(recovered.records.filter(record => record.kind === "evidence.check"))
      .toStrictEqual(partial.records.filter(record => record.kind === "evidence.check"))
  }
  await unchanged()
  expect(canonicalJson(partial)).toBe(original)
}

it("recovers retained check execution after eviction without duplicating the publication", async () => {
  await verifyRecovery(executionGap)
})

it("withholds the readable latest publication until the journal recovers after eviction", async () => {
  await verifyRecovery(publicationGap)
})
