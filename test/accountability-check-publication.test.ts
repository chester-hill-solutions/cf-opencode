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

function evidence(gap: Gap, suffix = "") {
  const key = "tenant:tenant-a:agent:agent-a:C1:" + (gap === executionGap ? "check-recovery" : "publication-recovery") + suffix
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
    const envelope = await exportAccountabilityBundle({
      scope, conversation: local, now, exportID: gap ? ACCOUNTABILITY_EXPORT_ID : "00000000-0000-4000-8000-000000000002",
      settings: { policy: data.policy, usageRows: [], usageSources: [], retirements: [], reconciliations: [] },
    })
    const verified = await verifyAccountabilityBundle(envelope, {
      expected: scope, canaries: ["CANARY_", "--no-env-file", data.logKey, ...data.publications.map(row => row.pullRequest.url)],
    })
    expect(verified.ok).toBe(true)
    return { envelope, publications, checks: local.checks }
  } finally {
    outbound.mockRestore()
    expect(attempts).toEqual([])
  }
}

function expectLocalChecks(data: Evidence, localChecks: Awaited<ReturnType<typeof readBundle>>["checks"], gap?: Gap) {
  expect(localChecks).toMatchObject([{ intent: data.intent }])
  if (gap === executionGap) expect(localChecks?.[0]?.execution).toBeUndefined()
  else expect(localChecks?.[0]?.execution).toMatchObject(data.execution)
}

async function checkedExport(data: Evidence, gap?: Gap) {
  const { intent, receipt } = data
  const { envelope, publications, checks: localChecks } = await readBundle(data, gap)
  expectLocalChecks(data, localChecks, gap)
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

async function seed(data: Evidence, phase: "idle" | "settling") {
  return runInDurableObject(data.conversation(), async (_, { storage }) => {
    await storage.put({
      state: { phase, pending: {}, seen: [], workspaceRepository: data.intent.binding },
      ["workspaceCheck:" + data.intent.requestID]: data.intent,
      [executionPrefix + data.execution.requestID]: data.execution,
      workspacePublication: data.latest, workspacePublicationJournal: data.journal,
    })
    await storage.setAlarm(Date.now() + 3_600_000)
    return snapshot(storage)
  })
}

async function verifyRecovery(gap: Gap) {
  const data = evidence(gap)
  const { conversation } = data
  const before = await seed(data, "idle")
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

async function cleanup(data: Evidence, action: "reset" | "delete", status: 200 | 409) {
  const method = action === "reset" ? "POST" : "DELETE"
  await runInDurableObject(data.conversation(), async instance => {
    const response = await instance.fetch(new Request(`https://conversation/${action}`, { method }))
    const body = await response.json()
    expect(response.status).toBe(status)
    if (status === 200) expect(body).toMatchObject({ ok: true })
    else expect(body).toMatchObject({ ok: false, error: expect.stringContaining("unresolved work") })
  })
}

async function passiveExport(data: Evidence, expected: "idle" | "settling" | "cleared" | Evidence["intent"]) {
  const inspect = () => runInDurableObject(data.conversation(), (_, { storage }) => snapshot(storage))
  const before = await inspect()
  const { rows } = before
  expect(rows.get("workspacePublication")).toStrictEqual(data.latest)
  expect(rows.get("workspacePublicationJournal")).toStrictEqual(data.journal)
  const intents = [...rows.keys()].filter(key => key.startsWith("workspaceCheck:"))
  const executions = [...rows.keys()].filter(key => key.startsWith(executionPrefix))
  expect(intents).toEqual(expected === "cleared" ? [] : ["workspaceCheck:" + data.intent.requestID])
  if (expected === "idle" || expected === "settling") {
    expect(rows.get("state")).toMatchObject({ phase: expected, workspaceRepository: data.intent.binding })
    expect(executions).toEqual([executionPrefix + data.execution.requestID])
    expect(rows.get("workspaceCheck:" + data.intent.requestID)).toStrictEqual(data.intent)
    expect(rows.get(executionPrefix + data.execution.requestID)).toStrictEqual(data.execution)
    const envelope = await checkedExport(data)
    expect(isDeepStrictEqual(await inspect(), before)).toBe(true)
    return envelope
  }
  expect(rows.has("state")).toBe(false)
  expect(executions).toEqual([])
  const { envelope, checks } = await readBundle(data)
  expect(isDeepStrictEqual(await inspect(), before)).toBe(true)
  // Completeness covers the retained rows at this read, including an empty check inventory.
  expect(envelope.bundle.complete).toBe(true)
  expect(envelope.bundle.gaps).toEqual([])
  const source = envelope.bundle.sources.find(row => row.source === "conversation")
  expect(source?.watermark.split(";")).toContain(expected === "cleared" ? "checks:0" : "checks:1")
  if (expected === "cleared") {
    expect(checks).toEqual([])
    expect(envelope.records.some(row => row.kind === "evidence.check" || row.kind === "repository.binding")).toBe(false)
  } else {
    expect(rows.get("workspaceCheck:" + expected.requestID)).toStrictEqual(expected)
    expect(checks).toMatchObject([{ intent: expected }])
    expect(checks?.[0]?.execution).toBeUndefined()
  }
  return envelope
}

for (const action of ["reset", "delete"] as const) {
  it(`keeps both draft receipts and removes the old check across ${action} and eviction`, async () => {
    const data = evidence(publicationGap, "-" + action)
    await seed(data, "idle")
    const prior = await passiveExport(data, "idle")
    const original = canonicalJson(prior)
    const drafts = prior.records.filter(row => row.kind === "publication.receipt")
    await cleanup(data, action, 200)
    const cleared = await passiveExport(data, "cleared")
    expect(cleared.records.filter(row => row.kind === "publication.receipt")).toStrictEqual(drafts)
    await evictDurableObject(data.conversation())
    expect(await passiveExport(data, "cleared")).toStrictEqual(cleared)

    // A new stored intent with the same ID must never inherit the old passing execution.
    const intent = {
      ...data.intent, commitOID: "6".repeat(40), createdAt: data.completedAt + 2000,
      source: { treeOID: "5".repeat(40), sourceSHA256: "4".repeat(64) },
    }
    await runInDurableObject(data.conversation(), (_, { storage }) => storage.put("workspaceCheck:" + intent.requestID, intent))
    const reused = await passiveExport(data, intent)
    expect(reused.records.filter(row => row.kind === "evidence.check")).toMatchObject([{
      occurredAt: iso(intent.createdAt), recordedAt: null,
      payload: {
        requestID: intent.requestID, commit: intent.commitOID, tree: intent.source.treeOID,
        sourceSHA256: intent.source.sourceSHA256, execution: null, argv: null,
      },
    }])
    expect(reused.records.filter(row => row.kind === "publication.receipt")).toStrictEqual(drafts)
    expect(canonicalJson(prior)).toBe(original)
  })

  it(`preserves check execution and draft receipts when ${action} refuses unresolved work`, async () => {
    const data = evidence(publicationGap, "-" + action + "-refused")
    await seed(data, "settling")
    const prior = await passiveExport(data, "settling")
    const original = canonicalJson(prior)
    await cleanup(data, action, 409)
    expect(await passiveExport(data, "settling")).toStrictEqual(prior)
    await evictDurableObject(data.conversation())
    expect(await passiveExport(data, "settling")).toStrictEqual(prior)
    expect(canonicalJson(prior)).toBe(original)
  })
}
