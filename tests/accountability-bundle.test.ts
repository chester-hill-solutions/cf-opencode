import { afterEach, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { canonicalJson, bundleDigest, compareCodeUnits, recordsByteLength, recordsDigest } from "../src/accountability/canonical"
import { AccountabilityExportError, type AccountabilityExportErrorCode } from "../src/accountability/errors"
import { exportAccountabilityBundle } from "../src/accountability/export"
import { verifyAccountabilityBundle } from "../src/accountability/verify"
import type { AccountabilityEnvelope, AccountabilityRecord } from "../src/accountability/schema"
import {
  accountabilityFixture, ACCOUNTABILITY_CANARIES, ACCOUNTABILITY_T0,
  ACCOUNTABILITY_TENANT, ACCOUNTABILITY_CONVERSATION_KEY, ACCOUNTABILITY_ID,
} from "./accountability-fixture"

async function decisionsBundle() {
  return exportAccountabilityBundle(accountabilityFixture())
}

async function metadataBundle() {
  const fixture = accountabilityFixture()
  fixture.scope.contentMode = "metadata"
  return exportAccountabilityBundle(fixture)
}

function required<T>(value: T | undefined | null, name: string): T {
  if (value === undefined || value === null) throw new Error("missing " + name)
  return value
}

function recordOfKind<K extends AccountabilityRecord["kind"]>(envelope: AccountabilityEnvelope, kind: K): Extract<AccountabilityRecord, { kind: K }> {
  const record = envelope.records.find((candidate) => candidate.kind === kind)
  if (!record || record.kind !== kind) throw new Error("missing record " + kind)
  return record as Extract<AccountabilityRecord, { kind: K }>
}

function redactionFields(record: AccountabilityRecord): string[] {
  return (record.redactions ?? []).map((entry) => entry.field)
}

function expectDecisionKinds(envelope: AccountabilityEnvelope) {
  const kinds = new Set(envelope.records.map((record) => record.kind))
  const expected = [
    "policy.snapshot", "repository.binding", "objective.link", "turn.lifecycle", "usage.settlement",
    "decision.permission", "evidence.check", "publication.receipt", "evidence.review",
    "usage.model_call", "usage.aggregate", "usage.hold", "usage.retirement", "usage.cutover", "usage.reconciliation",
  ]
  for (const kind of expected) expect(kinds.has(kind as never), kind).toBe(true)
}

function expectDecisionFields(envelope: AccountabilityEnvelope) {
  const decision = recordOfKind(envelope, "decision.permission")
  expect(decision.payload.route).toBe("browser")
  expect(decision.payload.action).toBe("shell")
  expect(decision.payload.policyRevision).toEqual({ settingsVersion: 7, policyDigest: null })
  const policy = recordOfKind(envelope, "policy.snapshot")
  expect(policy.payload.permissions.lists?.allow).toEqual(["git status *"])
  expect(policy.payload.internet.hosts).toEqual(["api.example.com"])
  const check = recordOfKind(envelope, "evidence.check")
  expect(check.payload.argv).toEqual(["bun", "--no-env-file", "test", "CANARY_ARGV_PATH"])
  expect(recordOfKind(envelope, "publication.receipt").payload.pullRequest.url).toBe("https://github.com/example/repo/pull/42")
}

function expectFixtureContainsCanaries() {
  const raw = JSON.stringify(accountabilityFixture())
  for (const canary of ACCOUNTABILITY_CANARIES) expect(raw).toContain(canary)
}

function expectNoPrivateCanaries(metadata: AccountabilityEnvelope, decisions: AccountabilityEnvelope) {
  const metadataText = JSON.stringify(metadata)
  const decisionsText = JSON.stringify(decisions)
  for (const canary of ACCOUNTABILITY_CANARIES) {
    expect(metadataText).not.toContain(canary)
    if (canary !== "CANARY_ARGV_PATH") expect(decisionsText).not.toContain(canary)
  }
  expect(decisionsText).toContain("CANARY_ARGV_PATH")
  expect(decisionsText).not.toContain("authorizedAt")
  expect(decisionsText).not.toContain("workspaces/example")
}

function expectMetadataRedactions(envelope: AccountabilityEnvelope) {
  const policy = recordOfKind(envelope, "policy.snapshot")
  expect(policy.payload.permissions.lists).toBeNull()
  expect(policy.payload.internet.hosts).toBeNull()
  expect(redactionFields(policy)).toContain("payload.permissions.lists")
  expect(redactionFields(policy)).toContain("payload.internet.hosts")
  const check = recordOfKind(envelope, "evidence.check")
  expect(check.payload.argv).toBeNull()
  expect(redactionFields(check)).toContain("payload.argv")
  const publication = recordOfKind(envelope, "publication.receipt")
  expect(publication.payload.pullRequest.url).toBeNull()
  expect(redactionFields(publication)).toContain("payload.pullRequest.url")
  const review = recordOfKind(envelope, "evidence.review")
  expect(review.payload.commentURL).toBeNull()
  expect(redactionFields(review)).toContain("payload.commentURL")
  expect(redactionFields(recordOfKind(envelope, "usage.reconciliation")))
    .toEqual(["evidenceReference", "approvalReference", "operator", "quiescence"])
  const decision = recordOfKind(envelope, "decision.permission")
  expect(decision.payload.action).toBeNull()
  expect(redactionFields(decision)).toContain("payload.action")
}

async function resignBundle(envelope: AccountabilityEnvelope): Promise<AccountabilityEnvelope> {
  const records = envelope.records
  envelope.bundle.records = { count: records.length, bytes: recordsByteLength(records), sha256: await recordsDigest(records) }
  envelope.bundle.sources = await Promise.all(envelope.bundle.sources.map(async (source) => {
    const selected = records.filter((record) => record.source.store === source.source)
    return { ...source, recordCount: selected.length, digest: await recordsDigest(selected) }
  }))
  return envelope
}

async function rangedBundle(): Promise<AccountabilityEnvelope> {
  const fixture = accountabilityFixture()
  fixture.scope.from = "2026-12-18T00:00:00.000Z"
  fixture.scope.to = "2026-12-18T23:59:59.000Z"
  return exportAccountabilityBundle(fixture)
}

async function expectOutsideRecordRefusal(ranged: AccountabilityEnvelope) {
  const outside = structuredClone(ranged)
  const moved = outside.records.find((record) => record.kind === "turn.lifecycle")
  if (moved?.kind === "turn.lifecycle") moved.occurredAt = "2026-12-17T00:00:00.000Z"
  const result = await verifyAccountabilityBundle(outside)
  expect(result.ok).toBe(false)
  expect(result.ok === false && result.errors.map((error) => error.code)).toContain("record_out_of_range")
}

async function expectNullDateRangeRefusal(ranged: AccountabilityEnvelope) {
  const dated = structuredClone(ranged)
  recordOfKind(dated, "usage.aggregate").payload.date = "2026-12-17"
  recordOfKind(dated, "usage.hold").payload.date = "2026-12-17"
  await resignBundle(dated)
  const result = await verifyAccountabilityBundle(dated)
  expect(result.ok).toBe(false)
  expect(result.ok === false && result.errors.map((error) => error.code)).toContain("record_out_of_range")
}

async function expectOneSidedRangeRefusal(metadata: AccountabilityEnvelope) {
  const oneSided = structuredClone(metadata)
  oneSided.bundle.filters.from = "2026-12-18T00:00:00.000Z"
  oneSided.bundle.filters.to = null
  const result = await verifyAccountabilityBundle(oneSided)
  expect(result.ok).toBe(false)
  expect(result.ok === false && result.errors.map((error) => error.code)).toContain("invalid_range")
}

async function expectForbiddenMarker(marker: string) {
  const forbidden = structuredClone(await metadataBundle())
  recordOfKind(forbidden, "policy.snapshot").payload.model = marker
  const result = await verifyAccountabilityBundle(forbidden)
  expect(result.ok).toBe(false)
  expect(result.ok === false && result.errors.some((error) => error.code === "forbidden_content")).toBe(true)
  expect(JSON.stringify(result)).not.toContain(marker)
}

async function expectsCode(promise: Promise<unknown>, code: AccountabilityExportErrorCode) {
  try {
    await promise
    throw new Error("expected refusal")
  } catch (error) {
    expect(error).toBeInstanceOf(AccountabilityExportError)
    expect((error as AccountabilityExportError).code).toBe(code)
  }
}

test("canonical JSON is deterministic and rejects non-canonical values", () => {
  expect(canonicalJson({ b: 1, a: { d: true, c: null } })).toBe('{"a":{"c":null,"d":true},"b":1}')
  expect(canonicalJson([{ z: 1, a: 2 }])).toBe('[{"a":2,"z":1}]')
  expect(() => canonicalJson({ value: Number.NaN })).toThrow()
  expect(() => canonicalJson({ value: Infinity })).toThrow()
  expect(() => canonicalJson({ value: undefined })).toThrow()
  expect(() => canonicalJson({ value: new Date() })).toThrow()
  expect(() => canonicalJson(JSON.parse('{"__proto__":{"x":1},"a":2}'))).toThrow()
  expect(() => canonicalJson(JSON.parse('{"constructor":1}'))).toThrow()
  const sparse: unknown[] = []
  sparse.length = 2
  sparse[1] = 1
  expect(() => canonicalJson(sparse)).toThrow()
  const mixed = ["a", "B", "A", "b", "z", "é"]
  expect([...mixed].sort(compareCodeUnits)).toEqual(["A", "B", "a", "b", "z", "é"])
  expect(compareCodeUnits("B", "a")).toBe(-1)
})

test("decisions bundle is deterministic, verifies with a pinned digest and preserves unknowns", async () => {
  const first = await decisionsBundle()
  const second = await decisionsBundle()
  expect(canonicalJson(first)).toBe(canonicalJson(second))
  const digest = await bundleDigest(first)
  expect(digest).toBe(await bundleDigest(second))
  const verification = await verifyAccountabilityBundle(first, {
    expected: {
      tenantID: ACCOUNTABILITY_TENANT,
      conversationKey: ACCOUNTABILITY_CONVERSATION_KEY,
      accountingConversationID: ACCOUNTABILITY_ID,
    },
    pinnedDigest: digest,
  })
  expect(verification.ok).toBe(true)
  if (!verification.ok) return
  expect(verification.digest).toBe(digest)
  expect(verification.manifest.complete).toBe(true)
  expect(verification.manifest.gaps).toEqual([])
  expect(verification.manifest.unknowns).toEqual({
    unknownCostCount: 1,
    unresolvedHoldCount: 1,
    unreconciledFlag: true,
  })
  expectDecisionKinds(first)
  expectDecisionFields(first)
})

test("metadata mode redacts decision fields and never includes raw content canaries", async () => {
  const metadata = await metadataBundle()
  const decisions = await decisionsBundle()
  expectFixtureContainsCanaries()
  expectNoPrivateCanaries(metadata, decisions)
  expect((await verifyAccountabilityBundle(metadata)).ok).toBe(true)
  expectMetadataRedactions(metadata)
})

test("verifier rejects tampered, reordered, truncated, wrong-version and wrong-scope bundles", async () => {
  const original = await decisionsBundle()
  const tampered = structuredClone(original)
  const turn = tampered.records.find((record) => record.kind === "turn.lifecycle" && record.payload.turnID === "turn_1")
  if (turn?.kind === "turn.lifecycle") turn.payload.state = "running"
  const tamperedResult = await verifyAccountabilityBundle(tampered)
  expect(tamperedResult.ok).toBe(false)
  expect(tamperedResult.ok === false && tamperedResult.errors.map((e) => e.code)).toContain("records_digest_mismatch")

  const reordered = structuredClone(original)
  reordered.records.reverse()
  const reorderedResult = await verifyAccountabilityBundle(reordered)
  expect(reorderedResult.ok).toBe(false)
  expect(reorderedResult.ok === false && reorderedResult.errors.map((e) => e.code)).toContain("record_order_invalid")

  const truncated = structuredClone(original)
  truncated.records.pop()
  const truncatedResult = await verifyAccountabilityBundle(truncated)
  expect(truncatedResult.ok).toBe(false)

  const wrongVersion = structuredClone(original) as unknown as { bundle: { schemaVersion: number } }
  wrongVersion.bundle.schemaVersion = 2
  expect((await verifyAccountabilityBundle(wrongVersion)).ok).toBe(false)

  const extra = structuredClone(original) as unknown as Record<string, unknown>
  extra.extra = true
  expect((await verifyAccountabilityBundle(extra)).ok).toBe(false)

  const missingPart = structuredClone(original) as unknown as { bundle: Record<string, unknown> }
  delete missingPart.bundle.unknowns
  expect((await verifyAccountabilityBundle(missingPart)).ok).toBe(false)

  const missingSource = structuredClone(original)
  missingSource.bundle.sources = missingSource.bundle.sources.filter((source) => source.source !== "settings")
  const missingSourceResult = await verifyAccountabilityBundle(missingSource)
  expect(missingSourceResult.ok).toBe(false)
  expect(missingSourceResult.ok === false && missingSourceResult.errors.map((e) => e.code)).toContain("missing_source")

  const wrongScope = await verifyAccountabilityBundle(original, { expected: { tenantID: "other-tenant" } })
  expect(wrongScope.ok).toBe(false)
  expect(wrongScope.ok === false && wrongScope.errors.map((e) => e.code)).toContain("scope_mismatch")

  const wrongPin = await verifyAccountabilityBundle(original, { pinnedDigest: "0".repeat(64) })
  expect(wrongPin.ok).toBe(false)
  expect(wrongPin.ok === false && wrongPin.errors.map((e) => e.code)).toContain("pinned_digest_mismatch")
})

test("verifier refuses metadata leaks, out-of-range records and canaries without echoing content", async () => {
  const metadata = await metadataBundle()
  const leaked = structuredClone(metadata)
  const policy = leaked.records.find((record) => record.kind === "policy.snapshot")
  if (policy?.kind === "policy.snapshot") {
    policy.payload.permissions.lists = { allow: ["secret-pattern"], ask: [], deny: [] }
  }
  const leakedResult = await verifyAccountabilityBundle(leaked)
  expect(leakedResult.ok).toBe(false)
  expect(leakedResult.ok === false && leakedResult.errors.map((e) => e.code)).toContain("metadata_leak")
  const actionLeak = structuredClone(metadata)
  recordOfKind(actionLeak, "decision.permission").payload.action = "shell"
  const actionResult = await verifyAccountabilityBundle(actionLeak)
  expect(actionResult.ok).toBe(false)
  expect(actionResult.ok === false && actionResult.errors.map((e) => e.code)).toContain("metadata_leak")

  const ranged = await rangedBundle()
  expect((await verifyAccountabilityBundle(ranged)).ok).toBe(true)
  const turnIDs = ranged.records.filter((record) => record.kind === "turn.lifecycle")
  expect(turnIDs.map((record) => record.kind === "turn.lifecycle" ? record.payload.turnID : "")).toEqual(["turn_1"])
  await expectOutsideRecordRefusal(ranged)
  await expectNullDateRangeRefusal(ranged)
  await expectOneSidedRangeRefusal(metadata)

  const canaryResult = await verifyAccountabilityBundle(metadata, { canaries: [ACCOUNTABILITY_TENANT] })
  expect(canaryResult.ok).toBe(false)
  expect(canaryResult.ok === false && canaryResult.errors.some((error) => error.code === "forbidden_content")).toBe(true)
  expect(JSON.stringify(canaryResult)).not.toContain(ACCOUNTABILITY_TENANT)

  const markers = [
    "github_pat_CANARYCANARYCANARY1234567890",
    "xoxc-CANARYCANARY-1234567890",
    "xapp-CANARYCANARY-1234567890",
    "sk-ant-CANARYCANARYCANARY123456",
    "AKIAIOSFODNN7EXAMPLE",
    "Bearer abcdefghijklmnopqrstuvwxyz",
  ]
  for (const marker of markers) await expectForbiddenMarker(marker)
})

test("exporter refuses missing parts, invalid scope, invalid or wide ranges and bounds overflow", async () => {
  const missingState = accountabilityFixture()
  delete (missingState.conversation as { state?: unknown }).state
  await expectsCode(exportAccountabilityBundle(missingState), "missing_part")

  const missingPolicy = accountabilityFixture()
  missingPolicy.settings.policy = null
  await expectsCode(exportAccountabilityBundle(missingPolicy), "missing_part")

  const invalidScope = accountabilityFixture()
  invalidScope.scope.tenantID = ""
  await expectsCode(exportAccountabilityBundle(invalidScope), "invalid_scope")

  const invalidRange = accountabilityFixture()
  invalidRange.scope.from = "not-a-time"
  await expectsCode(exportAccountabilityBundle(invalidRange), "invalid_time_range")

  const inverted = accountabilityFixture()
  inverted.scope.from = "2026-12-19T00:00:00.000Z"
  inverted.scope.to = "2026-12-18T00:00:00.000Z"
  await expectsCode(exportAccountabilityBundle(inverted), "invalid_time_range")

  const wide = accountabilityFixture()
  wide.scope.from = "2025-01-01T00:00:00.000Z"
  wide.scope.to = "2026-12-18T00:00:00.000Z"
  await expectsCode(exportAccountabilityBundle(wide), "range_too_wide")

  const oneSided = accountabilityFixture()
  oneSided.scope.from = "2026-12-18T00:00:00.000Z"
  oneSided.scope.to = null
  await expectsCode(exportAccountabilityBundle(oneSided), "invalid_time_range")

  const tooMany = accountabilityFixture()
  tooMany.conversation.state.turns = Array.from({ length: 1001 }, (_, index) => ({
    id: "turn_" + index, state: "completed" as const, acceptedAt: ACCOUNTABILITY_T0, delivery: "queue" as const, digest: "digest",
  }))
  await expectsCode(exportAccountabilityBundle(tooMany), "bounds_exceeded")

  const tooLarge = accountabilityFixture()
  const baseIntent = required(tooLarge.conversation.checks?.[0]?.intent, "check intent")
  tooLarge.conversation.checks = Array.from({ length: 900 }, () => ({
    intent: { ...structuredClone(baseIntent), requestID: crypto.randomUUID(), argv: Array.from({ length: 64 }, () => "x".repeat(120)) },
  }))
  await expectsCode(exportAccountabilityBundle(tooLarge), "bounds_exceeded")
})

test("embedded conversation IDs bind to scope and mismatches are incomplete", async () => {
  const fixture = accountabilityFixture()
  const expectedID = "other-accounting-conversation"
  fixture.scope.accountingConversationID = expectedID
  const bundle = await exportAccountabilityBundle(fixture)
  expect(bundle.bundle.complete).toBe(false)
  expect(bundle.bundle.gaps.map((gap) => gap.reasonCode)).toContain("conversation_source_record_invalid")
  expect(bundle.bundle.gaps.map((gap) => gap.reasonCode)).toContain("settings_source_record_invalid")
  expect(JSON.stringify(bundle)).not.toContain(ACCOUNTABILITY_ID)
  expect(bundle.records.some((record) => record.kind === "usage.cutover")).toBe(false)
  expect(bundle.records.every((record) => record.scope.accountingConversationID === expectedID)).toBe(true)
  expect((await verifyAccountabilityBundle(bundle, { expected: { accountingConversationID: expectedID } })).ok).toBe(true)
  const wrong = await verifyAccountabilityBundle(bundle, { expected: { accountingConversationID: ACCOUNTABILITY_ID } })
  expect(wrong.ok).toBe(false)
  expect(wrong.ok === false && wrong.errors.map((error) => error.code)).toContain("scope_mismatch")
})

test("duplicate record IDs are conflict-counted and never emitted twice", async () => {
  const fixture = accountabilityFixture()
  const link = required(fixture.conversation.objectiveLinks?.[0], "objective link")
  fixture.conversation.objectiveLinks = [link, { ...link, verdict: "rejected" }]
  const turn = required(fixture.conversation.state.turns?.[0], "turn")
  fixture.conversation.state.turns = [...(fixture.conversation.state.turns ?? []), { ...turn }]
  const bundle = await exportAccountabilityBundle(fixture)
  expect(bundle.bundle.complete).toBe(false)
  expect(bundle.bundle.gaps.map((gap) => gap.reasonCode)).toContain("objective_source_record_invalid")
  expect(bundle.bundle.gaps.map((gap) => gap.reasonCode)).toContain("conversation_source_record_invalid")
  expect(new Set(bundle.records.map((record) => record.recordID)).size).toBe(bundle.records.length)
  expect((await verifyAccountabilityBundle(bundle)).ok).toBe(true)
})

test("malformed source fields become invalid-record gaps instead of aborting export", async () => {
  const fixture = accountabilityFixture()
  const policy = required(fixture.settings.policy, "policy")
  fixture.settings.policy = { ...policy, model: "", dailyBudgetUSD: -5, maxContainers: 0, pollSeconds: 0 }
  const turn = required(fixture.conversation.state.turns?.[0], "turn")
  Object.assign(turn, { delivery: "corrupt" })
  required(fixture.conversation.reviewEvidence?.[0], "review evidence").publishedAt = Number.NaN
  const check = required(fixture.conversation.checks?.[0]?.execution, "check execution")
  check.queuedAt = Number.NaN
  const usageRow = required(fixture.settings.usageRows?.[0], "usage row")
  usageRow.date = "2026-02-30"
  const bundle = await exportAccountabilityBundle(fixture)
  expect(bundle.bundle.complete).toBe(false)
  expect(bundle.bundle.gaps.map((gap) => gap.reasonCode)).toContain("settings_source_record_invalid")
  expect(bundle.bundle.gaps.map((gap) => gap.reasonCode)).toContain("conversation_source_record_invalid")
  expect(bundle.records.some((record) => record.kind === "policy.snapshot")).toBe(false)
  expect(bundle.records.some((record) => record.kind === "evidence.review")).toBe(false)
  expect(bundle.records.some((record) => record.kind === "evidence.check")).toBe(false)
  expect((await verifyAccountabilityBundle(bundle)).ok).toBe(true)
})

test("cutover opening balances are validated as a whole array", async () => {
  const valid = { date: "2026-12-17", costUSD: 0.1, input: 1, output: 2 }
  const cases = [
    Array.from({ length: 70 }, () => valid),
    [valid, { ...valid, costUSD: -1 }],
    [valid, null],
  ]
  for (const openingBalances of cases) {
    const fixture = accountabilityFixture()
    Object.assign(required(fixture.settings.cutover, "cutover"), { openingBalances })
    const bundle = await exportAccountabilityBundle(fixture)
    expect(bundle.bundle.complete).toBe(false)
    expect(bundle.bundle.gaps.map((gap) => gap.reasonCode)).toContain("settings_source_record_invalid")
    expect(bundle.records.some((record) => record.kind === "usage.cutover")).toBe(false)
    expect((await verifyAccountabilityBundle(bundle)).ok).toBe(true)
  }
})

test("malformed nested snapshot shapes become invalid-record gaps", async () => {
  const cases: Array<{ name: string; mode?: "metadata"; mutate: (fixture: ReturnType<typeof accountabilityFixture>) => void }> = [
    { name: "null turn", mutate: (fixture) => { (fixture.conversation.state.turns as unknown[]).push(null) } },
    { name: "review pull request", mutate: (fixture) => {
      Object.assign(required(fixture.conversation.reviewEvidence?.[0], "review"), { pullRequest: null })
    } },
    { name: "publication pull request", mutate: (fixture) => {
      Object.assign(required(fixture.conversation.publications?.[0], "publication"), { pullRequest: null })
    } },
    { name: "null review check", mutate: (fixture) => {
      Object.assign(required(fixture.conversation.reviewEvidence?.[0], "review"), { checks: [null] })
    } },
    { name: "metadata review check argv", mode: "metadata", mutate: (fixture) => {
      const review = required(fixture.conversation.reviewEvidence?.[0], "review")
      delete (required(review.checks[0], "review check") as { argv?: unknown }).argv
    } },
    { name: "check execution request", mutate: (fixture) => {
      Object.assign(required(fixture.conversation.checks?.[0]?.execution, "execution"), { receipt: { request: null } })
    } },
  ]
  for (const item of cases) {
    const fixture = accountabilityFixture()
    if (item.mode) fixture.scope.contentMode = item.mode
    item.mutate(fixture)
    const bundle = await exportAccountabilityBundle(fixture)
    expect(bundle.bundle.complete, item.name).toBe(false)
    expect(bundle.bundle.gaps.map((gap) => gap.reasonCode), item.name).toContain("conversation_source_record_invalid")
    expect((await verifyAccountabilityBundle(bundle)).ok, item.name).toBe(true)
  }
})

test("strict check/review lists and booleans become invalid gaps", async () => {
  const argvCases = [
    ["long argv", ["bun", "x".repeat(2049)]],
    ["object argv", ["bun", { bad: 1 }]],
    ["70 argv", Array.from({ length: 70 }, () => "arg")],
  ] as const
  for (const [name, argv] of argvCases) {
    const fixture = accountabilityFixture()
    Object.assign(required(fixture.conversation.checks?.[0]?.intent, "check intent"), { argv })
    const bundle = await exportAccountabilityBundle(fixture)
    expect(bundle.bundle.complete, name).toBe(false)
    expect(bundle.records.some((record) => record.kind === "evidence.check"), name).toBe(false)
    expect((await verifyAccountabilityBundle(bundle)).ok, name).toBe(true)
  }
  const manyChecks = accountabilityFixture()
  const review = required(manyChecks.conversation.reviewEvidence?.[0], "review")
  review.checks = Array.from({ length: 70 }, () => structuredClone(required(review.checks[0], "review check")))
  const manyChecksBundle = await exportAccountabilityBundle(manyChecks)
  expect(manyChecksBundle.bundle.complete).toBe(false)
  expect(manyChecksBundle.records.some((record) => record.kind === "evidence.review")).toBe(false)
  expect((await verifyAccountabilityBundle(manyChecksBundle)).ok).toBe(true)
  const booleanCases: Array<{ name: string; mutate: (fixture: ReturnType<typeof accountabilityFixture>) => void }> = [
    { name: "turn cancellation", mutate: (fixture) => {
      Object.assign(required(required(fixture.conversation.state.turns?.[0], "turn").cancellation, "cancellation"), { requested: "yes" })
    } },
    { name: "publication draft", mutate: (fixture) => {
      Object.assign(required(fixture.conversation.publications?.[0], "publication").pullRequest, { draft: "yes" })
    } },
    { name: "review draft", mutate: (fixture) => {
      Object.assign(required(fixture.conversation.reviewEvidence?.[0], "review").pullRequest, { draft: "yes" })
    } },
    { name: "settlement dispatched", mutate: (fixture) => {
      Object.assign(required(fixture.conversation.state.budgetReservation, "reservation"), { dispatched: "yes" })
    } },
    { name: "settlement exhausted", mutate: (fixture) => {
      Object.assign(required(fixture.conversation.state.settlementProgress, "progress"), { exhausted: "yes" })
    } },
  ]
  for (const item of booleanCases) {
    const fixture = accountabilityFixture()
    item.mutate(fixture)
    const bundle = await exportAccountabilityBundle(fixture)
    expect(bundle.bundle.complete, item.name).toBe(false)
    expect(bundle.bundle.gaps.map((gap) => gap.reasonCode), item.name).toContain("conversation_source_record_invalid")
    expect((await verifyAccountabilityBundle(bundle)).ok, item.name).toBe(true)
  }
})

test("non-array conversation collections and state.turns become invalid gaps", async () => {
  const collections = ["decisionReceipts", "checks", "publications", "reviewEvidence"] as const
  for (const key of collections) {
    const fixture = accountabilityFixture()
    Object.assign(fixture.conversation, { [key]: {} })
    const bundle = await exportAccountabilityBundle(fixture)
    expect(bundle.bundle.complete, key).toBe(false)
    expect(bundle.bundle.gaps.map((gap) => gap.reasonCode), key).toContain("conversation_source_record_invalid")
    expect((await verifyAccountabilityBundle(bundle)).ok, key).toBe(true)
  }
  const turnsFixture = accountabilityFixture()
  Object.assign(turnsFixture.conversation.state, { turns: {} })
  const turnsBundle = await exportAccountabilityBundle(turnsFixture)
  expect(turnsBundle.bundle.complete).toBe(false)
  expect(turnsBundle.bundle.gaps.map((gap) => gap.reasonCode)).toContain("conversation_source_record_invalid")
  expect(turnsBundle.records.some((record) => record.kind === "turn.lifecycle")).toBe(false)
  expect((await verifyAccountabilityBundle(turnsBundle)).ok).toBe(true)
})

test("malformed legacyOpening becomes an invalid settings gap rather than null", async () => {
  const fixture = accountabilityFixture()
  const row = required(fixture.settings.usageRows?.[0], "usage row")
  Object.assign(row.row, { legacyOpening: { costUSD: -1, input: 1, output: 2 } })
  const bundle = await exportAccountabilityBundle(fixture)
  expect(bundle.bundle.complete).toBe(false)
  expect(bundle.bundle.gaps.map((gap) => gap.reasonCode)).toContain("settings_source_record_invalid")
  expect(bundle.records.some((record) => record.kind === "usage.aggregate" && record.recordID.endsWith(row.date))).toBe(false)
  expect((await verifyAccountabilityBundle(bundle)).ok).toBe(true)
  const valid = accountabilityFixture()
  const validRow = required(valid.settings.usageRows?.[0], "usage row")
  Object.assign(validRow.row, { legacyOpening: { costUSD: 0.2, input: 2, output: 3 } })
  const validBundle = await exportAccountabilityBundle(valid)
  const aggregate = required(validBundle.records.find((record) =>
    record.kind === "usage.aggregate" && record.recordID.endsWith(row.date)), "aggregate row")
  expect(aggregate.kind === "usage.aggregate" && aggregate.payload.legacyOpening).toEqual({ costUSD: 0.2, input: 2, output: 3 })
})

test("verifier rejects out-of-range embedded timestamps and missing metadata action markers", async () => {
  const ranged = await rangedBundle()
  const policyTamper = structuredClone(ranged)
  const policy = recordOfKind(policyTamper, "policy.snapshot")
  policy.occurredAt = null
  policy.payload.updatedAt = "2020-01-01T00:00:00.000Z"
  await resignBundle(policyTamper)
  const policyResult = await verifyAccountabilityBundle(policyTamper)
  expect(policyResult.ok).toBe(false)
  expect(policyResult.ok === false && policyResult.errors.map((error) => error.code)).toContain("record_out_of_range")
  const settlementTamper = structuredClone(ranged)
  const settlement = recordOfKind(settlementTamper, "usage.settlement")
  settlement.occurredAt = null
  required(settlement.payload.operatorReconciliation, "reconciliation").createdAt = "2020-01-01T00:00:00.000Z"
  await resignBundle(settlementTamper)
  const settlementResult = await verifyAccountabilityBundle(settlementTamper)
  expect(settlementResult.ok).toBe(false)
  expect(settlementResult.ok === false && settlementResult.errors.map((error) => error.code)).toContain("record_out_of_range")
  const policyMismatch = structuredClone(ranged)
  recordOfKind(policyMismatch, "policy.snapshot").occurredAt = "2026-12-18T12:10:00.000Z"
  await resignBundle(policyMismatch)
  const policyMismatchResult = await verifyAccountabilityBundle(policyMismatch)
  expect(policyMismatchResult.ok).toBe(false)
  expect(policyMismatchResult.ok === false && policyMismatchResult.errors.map((error) => error.code)).toContain("record_timestamp_inconsistent")
  const settlementMismatch = structuredClone(ranged)
  recordOfKind(settlementMismatch, "usage.settlement").occurredAt = "2026-12-18T12:00:10.000Z"
  await resignBundle(settlementMismatch)
  const settlementMismatchResult = await verifyAccountabilityBundle(settlementMismatch)
  expect(settlementMismatchResult.ok).toBe(false)
  expect(settlementMismatchResult.ok === false && settlementMismatchResult.errors.map((error) => error.code)).toContain("record_timestamp_inconsistent")
  const markerMissing = structuredClone(await metadataBundle())
  recordOfKind(markerMissing, "decision.permission").redactions = []
  await resignBundle(markerMissing)
  const markerResult = await verifyAccountabilityBundle(markerMissing)
  expect(markerResult.ok).toBe(false)
  expect(markerResult.ok === false && markerResult.errors.map((error) => error.code)).toContain("redaction_missing")
})

test("long and slash identifiers become invalid-record gaps", async () => {
  const fixture = accountabilityFixture()
  const source = required(fixture.settings.usageSources?.[0], "usage source")
  source.sessionID = "s".repeat(250)
  source.sourceID = "x".repeat(250)
  const check = required(fixture.conversation.checks?.[0]?.intent, "check intent")
  check.requestID = "bad/id"
  const bundle = await exportAccountabilityBundle(fixture)
  expect(bundle.bundle.complete).toBe(false)
  expect(bundle.bundle.gaps.map((gap) => gap.reasonCode)).toContain("conversation_source_record_invalid")
  expect(bundle.bundle.gaps.map((gap) => gap.reasonCode)).toContain("settings_source_record_invalid")
  expect(bundle.records.some((record) => record.kind === "usage.model_call")).toBe(false)
  expect(bundle.records.some((record) => record.kind === "evidence.check")).toBe(false)
  expect((await verifyAccountabilityBundle(bundle)).ok).toBe(true)
})

test("verifier enforces status invariants and exporter refuses silent gap clipping", async () => {
  const base = await decisionsBundle()
  const inconsistent = structuredClone(base)
  inconsistent.bundle.gaps.push({ source: "conversation", kind: "not_recorded", reasonCode: "synthetic_gap", from: null, to: null })
  required(inconsistent.bundle.sources.find((source) => source.source === "conversation"), "conversation source").gapCodes.push("synthetic_gap")
  const inconsistentResult = await verifyAccountabilityBundle(inconsistent)
  expect(inconsistentResult.ok).toBe(false)
  expect(inconsistentResult.ok === false && inconsistentResult.errors.map((error) => error.code)).toContain("source_status_invalid")
  expect(inconsistentResult.ok === false && inconsistentResult.errors.map((error) => error.code)).toContain("completeness_mismatch")
  const partial = structuredClone(base)
  required(partial.bundle.sources.find((source) => source.source === "conversation"), "conversation source").status = "partial"
  partial.bundle.complete = false
  const partialResult = await verifyAccountabilityBundle(partial)
  expect(partialResult.ok).toBe(false)
  expect(partialResult.ok === false && partialResult.errors.map((error) => error.code)).toContain("source_status_invalid")
  const overflow = accountabilityFixture()
  overflow.conversation.unavailable = Array.from({ length: 33 }, (_, index) => ({
    source: "conversation", reasonCode: "gap_" + index,
  }))
  await expectsCode(exportAccountabilityBundle(overflow), "bounds_exceeded")
  const totalOverflow = accountabilityFixture()
  totalOverflow.conversation.unavailable = [
    ...Array.from({ length: 32 }, (_, index) => ({ source: "conversation" as const, reasonCode: "conv_" + index })),
    { source: "objective" as const, reasonCode: "objective_gap" },
  ]
  totalOverflow.settings.unavailable = Array.from({ length: 32 }, (_, index) => ({ reasonCode: "settings_" + index }))
  await expectsCode(exportAccountabilityBundle(totalOverflow), "bounds_exceeded")
})

test("offline verifier rejects settlement states that contradict retained source evidence", async () => {
  const bundle = await decisionsBundle()
  const settlement = recordOfKind(bundle, "usage.settlement")
  expect(settlement.payload.state).toBe("paused")
  expect(settlement.payload.holdActive).toBe(true)

  // Refresh record and source digests so those checks alone cannot reject the change.
  settlement.payload.state = "reconciled"
  await resignBundle(bundle)
  const result = await verifyAccountabilityBundle(bundle)
  expect(result.ok).toBe(false)
  expect(result.ok === false && result.errors.map((error) => error.code)).toContain("settlement_state_mismatch")
  settlement.payload.state = "paused"
  settlement.payload.holdDispatched = null
  const missing = await verifyAccountabilityBundle(await resignBundle(bundle))
  expect(missing.ok === false && missing.errors.map(error => error.code)).toContain("settlement_hold_mismatch")
})

test("source gaps and invalid records are explicit and make completeness false", async () => {
  const fixture = accountabilityFixture()
  fixture.conversation.unavailable = [{ source: "conversation", reasonCode: "checks_unavailable" }]
  fixture.conversation.invalidRecords = 2
  const bundle = await exportAccountabilityBundle(fixture)
  expect(bundle.bundle.complete).toBe(false)
  expect(bundle.bundle.gaps.map((gap) => gap.reasonCode)).toContain("checks_unavailable")
  expect(bundle.bundle.gaps.map((gap) => gap.reasonCode)).toContain("conversation_source_record_invalid")
  expect(bundle.bundle.sources.find((source) => source.source === "conversation")?.status).toBe("partial")
  expect((await verifyAccountabilityBundle(bundle)).ok).toBe(true)
})

test("missing settings accounting evidence is reported as unknown, not an empty source", async () => {
  const fixture = accountabilityFixture()
  delete fixture.settings.usageSources
  const bundle = await exportAccountabilityBundle(fixture)

  expect(bundle.bundle.complete).toBe(false)
  expect(bundle.bundle.gaps).toContainEqual({
    source: "settings",
    kind: "not_recorded",
    reasonCode: "settings_usageSources_not_read",
    from: null,
    to: null,
  })
  expect(bundle.bundle.sources.find((source) => source.source === "settings")?.status).toBe("partial")
  expect((await verifyAccountabilityBundle(bundle)).ok).toBe(true)
})

test("verifier requires policy and declared permission-decision evidence, but accepts honest gaps and empty decisions", async () => {
  const base = await decisionsBundle()

  // Recomputing hashes makes this a semantic completeness attack, not a digest failure.
  const missingPolicy = structuredClone(base)
  missingPolicy.records = missingPolicy.records.filter((record) => record.kind !== "policy.snapshot")
  await resignBundle(missingPolicy)
  const policyResult = await verifyAccountabilityBundle(missingPolicy)
  expect(policyResult.ok).toBe(false)
  expect(policyResult.ok === false && policyResult.errors.map((error) => error.code)).toContain("required_evidence_missing")

  // A source-declared receipt count cannot outnumber the retained decision records,
  // even when every digest and the rest of the manifest have been recomputed.
  const missingDecision = structuredClone(base)
  missingDecision.records = missingDecision.records.filter((record) => record.kind !== "decision.permission")
  await resignBundle(missingDecision)
  const decisionResult = await verifyAccountabilityBundle(missingDecision)
  expect(decisionResult.ok).toBe(false)
  expect(decisionResult.ok === false && decisionResult.errors.map((error) => error.code)).toContain("source_evidence_mismatch")

  const ranged = await rangedBundle()
  expect(ranged.records.some(record => record.kind === "decision.permission")).toBe(true)
  ranged.records = ranged.records.filter(record => record.kind !== "decision.permission")
  expect((await verifyAccountabilityBundle(await resignBundle(ranged))).ok).toBe(false)

  // Empty is valid when the source actually declares no receipts.
  const emptyDecisionsFixture = accountabilityFixture()
  emptyDecisionsFixture.conversation.decisionReceipts = []
  const emptyDecisions = await exportAccountabilityBundle(emptyDecisionsFixture)
  expect(emptyDecisions.records.some((record) => record.kind === "decision.permission")).toBe(false)
  expect((await verifyAccountabilityBundle(emptyDecisions)).ok).toBe(true)

  const filteredFixture = accountabilityFixture()
  filteredFixture.scope.from = "2026-12-19T00:00:00.000Z"
  filteredFixture.scope.to = "2026-12-19T23:59:59.000Z"
  const filteredDecisions = await exportAccountabilityBundle(filteredFixture)
  expect(filteredDecisions.records.some((record) => record.kind === "decision.permission")).toBe(false)
  expect(filteredDecisions.bundle.complete).toBe(false)
  expect(filteredDecisions.bundle.gaps.map((gap) => gap.reasonCode)).toContain("policy_snapshot_outside_range")
  expect(filteredDecisions.bundle.gaps.map(gap => gap.reasonCode)).toContain("permission_decisions_outside_range")
  expect((await verifyAccountabilityBundle(filteredDecisions)).ok).toBe(true)
  const source = required(filteredDecisions.bundle.sources.find(entry => entry.source === "conversation"), "conversation")
  source.watermark = source.watermark.replace(/decisionReceipts:\d+/, "decisionReceipts:0")
  expect((await verifyAccountabilityBundle(await resignBundle(filteredDecisions))).ok).toBe(false)

  const unreadDecisionsFixture = accountabilityFixture()
  delete unreadDecisionsFixture.conversation.decisionReceipts
  const unreadDecisions = await exportAccountabilityBundle(unreadDecisionsFixture)
  expect(unreadDecisions.bundle.complete).toBe(false)
  expect(unreadDecisions.bundle.gaps.map((gap) => gap.reasonCode)).toContain("permission_decisions_not_read")
  expect((await verifyAccountabilityBundle(unreadDecisions)).ok).toBe(true)

  // Missing policy evidence is acceptable only when the manifest makes that gap explicit.
  const gappedPolicy = structuredClone(missingPolicy)
  gappedPolicy.bundle.gaps.push({
    source: "settings", kind: "not_recorded", reasonCode: "policy_snapshot_not_recorded", from: null, to: null,
  })
  const gappedSettings = required(gappedPolicy.bundle.sources.find((source) => source.source === "settings"), "settings source")
  gappedSettings.gapCodes.push("policy_snapshot_not_recorded")
  gappedSettings.status = "partial"
  gappedPolicy.bundle.complete = false
  expect((await verifyAccountabilityBundle(gappedPolicy)).ok).toBe(true)
})

let directory: string | undefined
afterEach(async () => {
  if (directory) await rm(directory, { recursive: true, force: true })
  directory = undefined
})

async function runVerifier(args: string[]) {
  const child = Bun.spawn([process.execPath, "--no-env-file", "scripts/verify-accountability.ts", ...args], {
    stdout: "pipe", stderr: "pipe", env: {},
  })
  const [exit, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  return { exit, out, err }
}

test("offline CLI verifies, pins and refuses without echoing bundle content", async () => {
  directory = await mkdtemp(join(tmpdir(), "synthetic-accountability-"))
  const bundle = await decisionsBundle()
  const digest = await bundleDigest(bundle)
  const path = join(directory, "bundle.json")
  await writeFile(path, JSON.stringify(bundle))
  const verified = await runVerifier([path, "--sha256", digest])
  expect(verified.exit).toBe(0)
  expect(JSON.parse(verified.out).ok).toBe(true)
  expect(JSON.parse(verified.out).manifest.filters.tenantID).toBe(ACCOUNTABILITY_TENANT)
  const scoped = await runVerifier([path, "--tenant", ACCOUNTABILITY_TENANT, "--accounting-conversation-id", ACCOUNTABILITY_ID])
  expect(scoped.exit).toBe(0)
  expect(JSON.parse(scoped.out).manifest.filters.accountingConversationID).toBe(ACCOUNTABILITY_ID)
  const wrongTenant = await runVerifier([path, "--tenant", "other-tenant"])
  expect(wrongTenant.exit).toBe(1)
  expect(JSON.parse(wrongTenant.out).errors[0].code).toBe("scope_mismatch")
  const wrongPin = await runVerifier([path, "--sha256", "0".repeat(64)])
  expect(wrongPin.exit).toBe(1)
  expect(JSON.parse(wrongPin.out).errors[0].code).toBe("pinned_digest_mismatch")

  const tampered = structuredClone(bundle)
  const policy = tampered.records.find((record) => record.kind === "policy.snapshot")
  if (policy?.kind === "policy.snapshot") policy.payload.model = "Authorization: Bearer CANARY_CLI_SECRET"
  const tamperedPath = join(directory, "tampered.json")
  await writeFile(tamperedPath, JSON.stringify(tampered))
  const refused = await runVerifier([tamperedPath])
  expect(refused.exit).toBe(1)
  expect(refused.out).not.toContain("CANARY_CLI_SECRET")
  expect(JSON.parse(refused.out).ok).toBe(false)

  const invalidPath = join(directory, "invalid.json")
  await writeFile(invalidPath, "{CANARY_INVALID_JSON")
  const invalid = await runVerifier([invalidPath])
  expect(invalid.exit).toBe(1)
  expect(invalid.out).not.toContain("CANARY_INVALID_JSON")
})
