import { describe, expect, test } from "bun:test"
import {
  RECEIPT_SCHEMA, ReceiptError, assertRedactedReceipt, redactionFindings, renderReceiptMarkdown,
  serializeReceipt, validateReceipt, type QualificationReceipt, type ReceiptCheck,
} from "./receipt"

const commit = "a".repeat(40)
const baseImage = "registry.example.test/base@sha256:" + "b".repeat(64)
const eventedImage = "registry.example.test/evented@sha256:" + "c".repeat(64)

function receipt(): QualificationReceipt {
  return {
    schema: RECEIPT_SCHEMA,
    suite: "r1-9-core",
    runID: "g1q-testrun-abc123",
    generatedAt: "2026-12-15T12:00:00.000Z",
    candidate: {
      commit,
      workerVersion: "version-1",
      images: { base: baseImage, evented: eventedImage },
      profile: "custom-1cpu-2gib",
    },
    environment: {
      label: "g1q-testrun-abc123",
      host: "g1q-testrun-abc123.workers.dev",
      tenancyMode: "strict",
      migrations: ["0001_tenancy.sql", "0006_quota_integration.sql"],
    },
    checks: [{
      checkID: "r1-9.identity.malformed_bearer",
      expected: "401 invalid_api_key",
      observed: { status: 401, code: "invalid_api_key", foreignDenied: true },
      pass: true,
      latencyMs: 12,
      counts: { requests: 1 },
    }],
    limitations: ["Offline core receipt."],
    residuals: ["Deployed receipt requires approved staging."],
    cleanup: {
      attempted: true,
      confirmed: true,
      workerAbsent: true,
      containerAppsAbsent: true,
      d1Absent: true,
      r2Absent: true,
    },
  }
}

function firstCheck(value: QualificationReceipt): ReceiptCheck {
  const check = value.checks[0]
  if (!check) throw new Error("missing check")
  return check
}

function replaceFirstCheck(value: QualificationReceipt, patch: Partial<ReceiptCheck>): void {
  value.checks = [{ ...firstCheck(value), ...patch }]
}

describe("receipt schema and redaction", () => {
  test("validates and serializes an allowlisted g1-qualification/v1 receipt", () => {
    const value = receipt()
    expect(validateReceipt(value)).toEqual({ ok: true, errors: [] })
    const serialized = serializeReceipt(value)
    expect(JSON.parse(serialized)).toEqual(value)
    expect(serializeReceipt(value)).toEndWith("\n")
    const markdown = renderReceiptMarkdown(value)
    expect(markdown).toContain("# G1 qualification receipt — r1-9-core")
    expect(markdown).toContain("r1-9.identity.malformed_bearer")
    expect(markdown).toContain("Checks: 1/1 passed")
  })

  test("rejects wrong schema, unknown keys and non-allowlisted observed fields", () => {
    expect(validateReceipt({ ...receipt(), schema: "other/v1" }).ok).toBe(false)
    expect(validateReceipt({ ...receipt(), extra: true }).ok).toBe(false)
    const unknownObserved = receipt()
    replaceFirstCheck(unknownObserved, { observed: { status: 401, rawBody: "text" } })
    expect(validateReceipt(unknownObserved).ok).toBe(false)
    const unknownCount = receipt()
    replaceFirstCheck(unknownCount, { counts: { secret: 1 } })
    expect(validateReceipt(unknownCount).ok).toBe(false)
    const badCheck = receipt()
    replaceFirstCheck(badCheck, { checkID: "Bad ID" })
    expect(validateReceipt(badCheck).ok).toBe(false)
    expect(validateReceipt("not a receipt").ok).toBe(false)
    const noChecks = receipt()
    noChecks.checks = []
    expect(validateReceipt(noChecks).ok).toBe(false)
  })

  test("fails redaction self-check on generated secrets, markers and token shapes without echoing them", () => {
    const secret = "g1q-generated-secret-value-123456"
    const marker = "G1Q_TESTRUN__MARKER_A1"
    const token = "ska_v1_" + "a".repeat(24) + "_" + "b".repeat(43)
    const value = receipt()
    replaceFirstCheck(value, { observed: { status: 401, code: token } })
    const findings = redactionFindings(value, { secrets: [secret], markers: [marker] })
    expect(findings).toContain("api_key_token")
    expect(findings.join(" ")).not.toContain(token)
    expect(() => assertRedactedReceipt(value, { secrets: [secret], markers: [marker] })).toThrow(ReceiptError)
    try {
      assertRedactedReceipt(value, { secrets: [secret], markers: [marker] })
    } catch (error) {
      expect(error).toBeInstanceOf(ReceiptError)
      expect((error as ReceiptError).code).toBe("redaction_failed")
      expect((error as ReceiptError).details.join(" ")).not.toContain(token)
    }
    const markerReceipt = receipt()
    markerReceipt.limitations = ["leaked " + marker]
    expect(() => assertRedactedReceipt(markerReceipt, { markers: [marker] })).toThrow(ReceiptError)
    const secretReceipt = receipt()
    secretReceipt.residuals = ["leaked " + secret]
    expect(redactionFindings(secretReceipt, { secrets: [secret] })).toContain("generated_secret_or_marker_present")
    expect(() => serializeReceipt(secretReceipt, { secrets: [secret] })).toThrow(ReceiptError)
  })
})
