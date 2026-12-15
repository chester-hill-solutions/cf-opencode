import { describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { finalizeReceipts } from "./finalize-receipts"
import {
  RECEIPT_SCHEMA, renderReceiptMarkdown, serializeReceipt, validateReceipt, type QualificationReceipt,
} from "./receipt"

function pendingReceipt(): QualificationReceipt {
  return {
    schema: RECEIPT_SCHEMA,
    suite: "r1-9-core",
    runID: "g1q-testrun-abc123",
    generatedAt: "2026-12-15T12:00:00.000Z",
    candidate: {
      commit: "a".repeat(40),
      workerVersion: null,
      images: {
        base: "registry.example.test/base@sha256:" + "b".repeat(64),
        evented: "registry.example.test/evented@sha256:" + "c".repeat(64),
      },
      profile: "custom-1cpu-2gib",
    },
    environment: {
      label: "g1q-testrun-abc123",
      host: "g1q-testrun-abc123.workers.dev",
      tenancyMode: "strict",
      migrations: ["0001_tenancy.sql"],
    },
    checks: [{
      checkID: "r1-9.identity.malformed_bearer",
      expected: "401 invalid_api_key",
      observed: { status: 401, code: "invalid_api_key" },
      pass: true,
      latencyMs: 12,
    }],
    limitations: ["Deployed receipt."],
    residuals: ["None."],
    cleanup: {
      attempted: false, confirmed: false, workerAbsent: false,
      containerAppsAbsent: false, d1Absent: false, r2Absent: false,
    },
  }
}

describe("finalize deployed receipts", () => {
  test("patches teardown cleanup into JSON and Markdown receipts", async () => {
    const dir = await mkdtemp(resolve(tmpdir(), "g1-finalize-"))
    try {
      const receipt = pendingReceipt()
      await writeFile(resolve(dir, "g1-r1-9-core-deployed.json"), serializeReceipt(receipt), "utf8")
      await writeFile(resolve(dir, "g1-r1-9-core-deployed.md"), renderReceiptMarkdown(receipt), "utf8")
      const teardownPath = resolve(dir, "teardown.json")
      await writeFile(teardownPath, JSON.stringify({
        ok: true, mode: "teardown",
        cleanup: {
          attempted: true, confirmed: true, workerAbsent: true,
          containerAppsAbsent: true, d1Absent: true, r2Absent: true,
        },
      }), "utf8")
      expect(await finalizeReceipts(dir, teardownPath)).toBe(1)
      const patched = JSON.parse(await readFile(resolve(dir, "g1-r1-9-core-deployed.json"), "utf8")) as QualificationReceipt
      expect(validateReceipt(patched)).toEqual({ ok: true, errors: [] })
      expect(patched.cleanup).toEqual({
        attempted: true, confirmed: true, workerAbsent: true,
        containerAppsAbsent: true, d1Absent: true, r2Absent: true,
      })
      expect(await readFile(resolve(dir, "g1-r1-9-core-deployed.md"), "utf8")).toContain("Cleanup confirmed: true")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("fails when the teardown file has no cleanup block", async () => {
    const dir = await mkdtemp(resolve(tmpdir(), "g1-finalize-"))
    try {
      await writeFile(resolve(dir, "teardown.json"), JSON.stringify({ ok: false }), "utf8")
      await expect(finalizeReceipts(dir, resolve(dir, "teardown.json"))).rejects.toThrow("teardown_cleanup_missing")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
