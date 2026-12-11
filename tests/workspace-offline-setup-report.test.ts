import { expect, test } from "bun:test"
import type { Env } from "../src/env"
import { checkCollectorConfig, handleCheckCollectorRequest } from "../src/workspace-check-collector"
import type { WorkspaceCheckLocalReceipt } from "../src/workspace-check"
import {
  WORKSPACE_OFFLINE_SETUP_ARGV, WORKSPACE_OFFLINE_SETUP_LOCKFILE, WORKSPACE_OFFLINE_SETUP_MANIFEST, workspaceOfflineSetupInputs,
} from "../src/workspace-offline-setup"
import {
  parseWorkspaceOfflineSetupRecord, parseWorkspaceOfflineSetupReport, workspaceOfflineSetupEvidence, workspaceOfflineSetupReportSHA256,
  workspaceOfflineSetupReview, WORKSPACE_OFFLINE_SETUP_REPORTS_SEGMENT,
} from "../src/workspace-offline-setup-report"
import { checkBinding, checkRequest, checkSnapshotFiles } from "./fixtures/workspace-check"

const collectorID = "33333333-3333-4333-8333-333333333333"
const log = { sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", bytes: 0, capturedBytes: 0, truncated: false }
const collectorToken = "synthetic-offline-report-bearer-0123456789"

async function fixture(overrides: Partial<WorkspaceCheckLocalReceipt> = {}) {
  const snapshot = await checkSnapshotFiles({ "package.json": WORKSPACE_OFFLINE_SETUP_MANIFEST, "bun.lock": WORKSPACE_OFFLINE_SETUP_LOCKFILE })
  const request = { ...await checkRequest(), argv: [...WORKSPACE_OFFLINE_SETUP_ARGV], commitOID: snapshot.commit }
  const receipt: WorkspaceCheckLocalReceipt = {
    schemaVersion: 1, mode: "committed_only", provenance: "local_operator", request, binding: checkBinding, treeOID: snapshot.tree,
    sourceSHA256: snapshot.snapshotSHA256, platform: "linux/amd64", startedAt: 100, finishedAt: 120, outcome: "passed", exitCode: 0,
    freshness: { before: "matched", after: "matched" }, cleanupConfirmed: true, worktreeChanges: "unverified",
    baselineChecks: "not_run", testOrConfigChanges: "not_evaluated", logs: { stdout: log, stderr: log }, ...overrides,
  }
  const setup = workspaceOfflineSetupEvidence(await workspaceOfflineSetupInputs(snapshot))
  const report = parseWorkspaceOfflineSetupReport({ collectorID, receipt, setup })
  const ack = { requestID: receipt.request.requestID, reportSHA256: workspaceOfflineSetupReportSHA256(report), reportedAt: 160 }
  return { report, ack, head: { commit: snapshot.commit, tree: snapshot.tree }, pin: { imageID: request.imageID, platform: receipt.platform } }
}

test("reports have one canonical digest and stored acknowledgements must match it", async () => {
  const { report, ack } = await fixture()
  const reorderedSetup = Object.fromEntries(Object.entries(report.setup).reverse())
  const reordered = parseWorkspaceOfflineSetupReport({ setup: reorderedSetup, receipt: report.receipt, collectorID })
  expect(workspaceOfflineSetupReportSHA256(reordered)).toBe(ack.reportSHA256)
  expect(parseWorkspaceOfflineSetupRecord({ schemaVersion: 1, report, ack })).toEqual({ schemaVersion: 1, report, ack })
  expect(() => parseWorkspaceOfflineSetupRecord({ schemaVersion: 1, report, ack: { ...ack, reportSHA256: "f".repeat(64) } })).toThrow()
})

test("checks, machine receipts, and altered setup policy cannot be described as the fixture", async () => {
  const { report } = await fixture()
  const alternatives = [
    { ...report, receipt: { ...report.receipt, request: { ...report.receipt.request, argv: ["bun", "test"] } } },
    { ...report, receipt: { ...report.receipt, request: { ...report.receipt.request, target: "bound_base" } } },
    { ...report, receipt: { ...report.receipt, machineExecution: {
      state: "measured", startedAt: 101, stoppedAt: 119, machineIdentitySHA256: "a".repeat(64), receiptSHA256: "b".repeat(64),
    } } },
    { ...report, setup: { ...report.setup, manifest: { ...report.setup.manifest, path: "other.json" } } },
    { ...report, setup: { ...report.setup, artifactSHA256: "f".repeat(64) } },
    { ...report, setup: { ...report.setup, policy: { ...report.setup.policy, network: "enabled" } } },
    { ...report, setup: { ...report.setup, logContent: "untrusted" } },
  ]
  for (const alternative of alternatives) expect(() => parseWorkspaceOfflineSetupReport(alternative)).toThrow()
})

test("Review verifies only an exact current checkout and active checker pin without leaking collector internals", async () => {
  const { report, ack, head, pin } = await fixture()
  const stored = { schemaVersion: 1 as const, report, ack }
  const current = workspaceOfflineSetupReview(stored, head, pin)
  expect(current).toMatchObject({ comparison: "matches", checker: "matches", verified: true, provenance: "authenticated_collector" })
  for (const privateField of ["receipt", "collectorID", "logs", "reportSHA256"]) {
    expect(current).not.toHaveProperty(privateField)
  }
  expect(workspaceOfflineSetupReview(stored, null, pin)).toMatchObject({ comparison: "unknown", verified: false })
  expect(workspaceOfflineSetupReview(stored, { ...head, tree: "f".repeat(40) }, pin)).toMatchObject({ comparison: "different", verified: false })
  expect(workspaceOfflineSetupReview(stored, head, undefined)).toMatchObject({ comparison: "matches", checker: "unknown", verified: false })
  expect(workspaceOfflineSetupReview(stored, head, { ...pin, platform: "linux/arm64" })).toMatchObject({ checker: "different", verified: false })
})

test("matching history exposes failure, stale freshness and uncertain cleanup without a verification", async () => {
  const outcomes: Partial<WorkspaceCheckLocalReceipt>[] = [
    { outcome: "failed", exitCode: 1 },
    { freshness: { before: "matched", after: "stale" } },
    { cleanupConfirmed: false, outcome: "cleanup_unknown" },
  ]
  for (const outcome of outcomes) {
    const { report, ack, head, pin } = await fixture(outcome)
    const stored = { schemaVersion: 1 as const, report, ack }
    expect(workspaceOfflineSetupReview(stored, head, pin)).toMatchObject({ comparison: "matches", checker: "matches", verified: false })
  }
})

test("the public collector proxy returns only the matching raw acknowledgement", async () => {
  const { report, ack, pin } = await fixture()
  const received: string[] = []
  let actorAck = ack
  const env = {
    CHECK_COLLECTOR_ID: collectorID, CHECK_COLLECTOR_TOKEN: collectorToken, CHECK_SETUP_IMAGE_ID: pin.imageID,
    CHECK_RUNNER_PLATFORM: pin.platform,
    CONVERSATION: { getByName: (key: string) => ({
      fetch: async (url: string, options: RequestInit) => {
        received.push(key, new URL(url).pathname, String(options.body))
        return Response.json(actorAck)
      },
    }) },
  } as unknown as Env
  const path = `/api/check-collector/conversations/portable%3Afixture/${WORKSPACE_OFFLINE_SETUP_REPORTS_SEGMENT}`
  const send = (config: Env) => handleCheckCollectorRequest(
    new Request("https://worker.test" + path, { method: "POST", headers: { authorization: "Bearer " + collectorToken }, body: JSON.stringify(report) }),
    config, path,
  )

  const accepted = await send(env)
  expect(accepted.status).toBe(200)
  expect(await accepted.json()).toEqual(ack)
  expect(received).toEqual(["portable:fixture", `/workspace/check-collector/${WORKSPACE_OFFLINE_SETUP_REPORTS_SEGMENT}`, JSON.stringify(report)])
  actorAck = { ...ack, reportSHA256: "f".repeat(64) }
  expect((await send(env)).status).toBe(503)

  const alias = { ...env, CHECK_RUNNER_IMAGE_ID: pin.imageID, MCP_TOKEN: collectorToken }
  expect(checkCollectorConfig(alias).collectorID).toBe(collectorID)
  expect((await send(alias)).status).toBe(503)
  expect(received).toHaveLength(6)
})
