import { expect, test } from "bun:test"
import { exportAccountabilityBundle } from "../src/accountability/export"
import { readConversationAccountabilitySource, type AccountabilityExportInput } from "../src/accountability/sources"
import { verifyAccountabilityBundle } from "../src/accountability/verify"
import { accountabilityFixture, ACCOUNTABILITY_T0 } from "./accountability-fixture"

const collections = ["checks", "publications", "reviewEvidence"] as const
const allCollections = ["decisionReceipts", ...collections] as const

async function verifiedConversation(input: AccountabilityExportInput) {
  const envelope = await exportAccountabilityBundle(input)
  expect((await verifyAccountabilityBundle(envelope)).ok).toBe(true)
  const source = envelope.bundle.sources.find(entry => entry.source === "conversation")
  if (!source) throw new Error("missing conversation source")
  return { source, watermark: source.watermark.split(";"), ...envelope.bundle }
}

for (const omitted of [...collections.map(name => [name]), allCollections]) {
  test("unread conversation evidence reports exact gaps for " + omitted.join(", "), async () => {
    const input = accountabilityFixture()
    const range = { from: "2026-12-01T00:00:00.000Z", to: "2026-12-19T00:00:00.000Z" }
    Object.assign(input.scope, range)
    for (const name of omitted) delete input.conversation[name]
    const { complete, gaps, source, watermark } = await verifiedConversation(input)
    const codes = omitted.map(name => name === "decisionReceipts"
      ? "permission_decisions_not_read" : `conversation_${name}_not_read`)
    expect(complete).toBe(false)
    expect(source.status).toBe("partial")
    expect(source.gapCodes).toEqual(codes)
    expect(gaps).toEqual(codes.map(reasonCode => ({
      source: "conversation", kind: "not_recorded", reasonCode, ...range,
    })))
    for (const name of omitted) expect(watermark).toContain(name + ":unknown")
  })
}

test("explicit empty collections count as observed zeroes", async () => {
  for (const name of collections) {
    const input = accountabilityFixture()
    input.conversation[name] = []
    const { complete, gaps, source, watermark } = await verifiedConversation(input)
    expect(complete, name).toBe(true)
    expect(source.status, name).toBe("ok")
    expect(gaps, name).toEqual([])
    expect(watermark).toContain(name + ":0")
  }
})

test("the conversation reader supplies empty arrays without requiring objective links", async () => {
  const input = accountabilityFixture()
  input.conversation = await readConversationAccountabilitySource({
    get: async () => undefined, list: async <T>() => new Map<string, T>(),
  }, input.conversation.state, { now: ACCOUNTABILITY_T0 })
  const { complete, gaps, watermark } = await verifiedConversation(input)
  expect(complete).toBe(true)
  expect(gaps).toEqual([])
  for (const name of allCollections) {
    expect(input.conversation[name]).toEqual([])
    expect(watermark).toContain(name + ":0")
  }
})

test("malformed, unavailable and truncated evidence retain distinct gaps", async () => {
  const input = accountabilityFixture()
  Object.assign(input.conversation, { publications: null })
  input.conversation.checks = []
  input.conversation.unavailable = [{ source: "conversation", reasonCode: "checks_unavailable" }]
  input.conversation.truncated = ["review_evidence_truncated"]
  const { complete, gaps } = await verifiedConversation(input)
  expect(complete).toBe(false)
  expect(gaps.map(({ kind, reasonCode }) => [kind, reasonCode])).toEqual([
    ["source_unavailable", "checks_unavailable"],
    ["truncated", "review_evidence_truncated"],
    ["invalid_source_record", "conversation_source_record_invalid"],
  ])
})

test("unread collections count toward the per-source and total gap limits", async () => {
  const input = accountabilityFixture()
  delete input.conversation.checks
  input.conversation.truncated = Array.from({ length: 31 }, (_, i) => "conv_" + i)
  input.settings.truncated = Array.from({ length: 32 }, (_, i) => "settings_" + i)
  const { source, gaps } = await verifiedConversation(input)
  expect(source.gapCodes).toHaveLength(32)
  expect(gaps).toHaveLength(64)
  expect(gaps).toContainEqual({
    source: "conversation", kind: "not_recorded", reasonCode: "conversation_checks_not_read", from: null, to: null,
  })
  input.conversation.unavailable = [{ source: "objective", reasonCode: "objective_gap" }]
  await expect(exportAccountabilityBundle(input)).rejects.toMatchObject({ code: "bounds_exceeded" })
  delete input.settings.truncated
  input.conversation.truncated.push("conv_31")
  await expect(exportAccountabilityBundle(input)).rejects.toMatchObject({ code: "bounds_exceeded" })
})
