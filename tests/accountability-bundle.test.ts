import { afterEach, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { canonicalJson, bundleDigest } from "../src/accountability/canonical"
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
  expect(decision.payload.policyRevision).toEqual({ settingsVersion: 7, policyDigest: null })
  const policy = recordOfKind(envelope, "policy.snapshot")
  expect(policy.payload.permissions.lists?.allow).toEqual(["git status *"])
  expect(policy.payload.internet.hosts).toEqual(["api.example.com"])
  const check = recordOfKind(envelope, "evidence.check")
  expect(check.payload.argv).toEqual(["bun", "--no-env-file", "test", "CANARY_ARGV_PATH"])
  expect(recordOfKind(envelope, "publication.receipt").payload.pullRequest.url).toBe("https://github.com/example/repo/pull/42")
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

  const ranged = await exportAccountabilityBundle({
    ...accountabilityFixture(),
    scope: {
      ...accountabilityFixture().scope,
      from: "2026-12-18T00:00:00.000Z",
      to: "2026-12-18T23:59:59.000Z",
    },
  })
  expect((await verifyAccountabilityBundle(ranged)).ok).toBe(true)
  const turnIDs = ranged.records.filter((record) => record.kind === "turn.lifecycle")
  expect(turnIDs.map((record) => record.kind === "turn.lifecycle" ? record.payload.turnID : "")).toEqual(["turn_1"])
  const outside = structuredClone(ranged)
  const moved = outside.records.find((record) => record.kind === "turn.lifecycle")
  if (moved?.kind === "turn.lifecycle") moved.occurredAt = "2026-12-17T00:00:00.000Z"
  const outsideResult = await verifyAccountabilityBundle(outside)
  expect(outsideResult.ok).toBe(false)
  expect(outsideResult.ok === false && outsideResult.errors.map((e) => e.code)).toContain("record_out_of_range")

  const canaryResult = await verifyAccountabilityBundle(metadata, { canaries: [ACCOUNTABILITY_TENANT] })
  expect(canaryResult.ok).toBe(false)
  expect(canaryResult.ok === false && canaryResult.errors.some((error) => error.code === "forbidden_content")).toBe(true)
  expect(JSON.stringify(canaryResult)).not.toContain(ACCOUNTABILITY_TENANT)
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

  const tooMany = accountabilityFixture()
  tooMany.conversation.state.turns = Array.from({ length: 1001 }, (_, index) => ({
    id: "turn_" + index, state: "completed" as const, acceptedAt: ACCOUNTABILITY_T0, delivery: "queue" as const, digest: "digest",
  }))
  await expectsCode(exportAccountabilityBundle(tooMany), "bounds_exceeded")

  const tooLarge = accountabilityFixture()
  tooLarge.conversation.checks = Array.from({ length: 12 }, (_, index) => ({
    intent: {
      requestID: "check-" + index, commitOID: "a".repeat(40), argv: Array.from({ length: 64 }, () => "x".repeat(2000)),
      status: "exported", createdAt: ACCOUNTABILITY_T0,
    } as never,
  }))
  await expectsCode(exportAccountabilityBundle(tooLarge), "bounds_exceeded")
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
