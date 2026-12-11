import { afterEach, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runWorkspaceCheck } from "../scripts/workspace-check"
import { parseWorkspaceCheckLocalReceipt, type WorkspaceCheckRequest } from "../src/workspace-check"
import {
  WORKSPACE_OFFLINE_SETUP_ARGV, WORKSPACE_OFFLINE_SETUP_LOCKFILE, WORKSPACE_OFFLINE_SETUP_MANIFEST,
} from "../src/workspace-offline-setup"
import {
  parseWorkspaceOfflineSetupReport, workspaceOfflineSetupReportSHA256,
  WORKSPACE_OFFLINE_SETUP_REPORTS_SEGMENT, WORKSPACE_OFFLINE_SETUP_REPORT_MAX_BYTES,
} from "../src/workspace-offline-setup-report"
import { checkRequest, checkSnapshotFiles } from "./fixtures/workspace-check"

const roots: string[] = []
const COLLECTOR_ID = "33333333-3333-4333-8333-333333333333"
const TOKEN = "synthetic-collector-token"
const freshID = "44444444-4444-4444-8444-444444444444"
const baseArgs = (out: string) => ["report-setup", "--url", "https://api.example.test", "--conversation", "task:1", "--out", out, "--json"]
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })

async function evidence() {
  const root = await mkdtemp(join(tmpdir(), "aboiteau-check-report-")); roots.push(root)
  const directory = join(root, "evidence")
  await mkdir(directory, { mode: 0o700 })
  const snapshot = await checkSnapshotFiles({ packageJson: "", "package.json": WORKSPACE_OFFLINE_SETUP_MANIFEST,
    "bun.lock": WORKSPACE_OFFLINE_SETUP_LOCKFILE, "extra.txt": "outside setup inputs" })
  const request: WorkspaceCheckRequest = { ...await checkRequest(), commitOID: snapshot.commit, argv: [...WORKSPACE_OFFLINE_SETUP_ARGV] }
  const receipt = parseWorkspaceCheckLocalReceipt({
    schemaVersion: 1, mode: "committed_only", provenance: "local_operator", request, binding: snapshot.workspaceRepository,
    treeOID: snapshot.tree, sourceSHA256: snapshot.snapshotSHA256, platform: "linux/amd64",
    startedAt: 1000, finishedAt: 2000, outcome: "passed", exitCode: 0, cleanupConfirmed: true,
    freshness: { before: "matched", after: "matched" }, worktreeChanges: "unverified",
    baselineChecks: "not_run", testOrConfigChanges: "not_evaluated",
    logs: { stdout: { sha256: createHash("sha256").update("").digest("hex"), bytes: 0, capturedBytes: 0, truncated: false },
      stderr: { sha256: createHash("sha256").update("").digest("hex"), bytes: 0, capturedBytes: 0, truncated: false } },
  })
  await writeFile(join(directory, "snapshot.json"), snapshot.canonicalJSON, { mode: 0o600 })
  await writeFile(join(directory, "receipt.json"), JSON.stringify(receipt, null, 2) + "\n", { mode: 0o600 })
  await writeFile(join(directory, "receipt-sha256.json"), JSON.stringify({ sha256: createHash("sha256").update(JSON.stringify(receipt)).digest("hex") }), { mode: 0o600 })
  return { directory, receipt, snapshot }
}

function options(fetcher: (request: Request) => Promise<Response>, dockerCalls: string[][] = []) {
  return {
    collectorToken: TOKEN, collectorID: COLLECTOR_ID, fetcher,
    docker: async (args: string[]) => { dockerCalls.push(args); throw new Error("Docker must not be used") },
  }
}

test("explicit report sends the exact validated body with collector auth and no local mutation or execution", async () => {
  const local = await evidence(), dockerCalls: string[][] = [], calls: string[] = [], bodies: string[] = []
  const beforeFiles = await readdir(local.directory)
  const beforeSnapshot = await readFile(join(local.directory, "snapshot.json"))
  const beforeReceipt = await readFile(join(local.directory, "receipt.json"))
  const fetcher = async (request: Request) => {
    calls.push(request.url)
    expect(request.method).toBe("POST")
    expect(request.redirect).toBe("error")
    expect(new URL(request.url).pathname).toBe(`/api/check-collector/conversations/task%3A1/${WORKSPACE_OFFLINE_SETUP_REPORTS_SEGMENT}`)
    expect(request.headers.get("authorization")).toBe(`Bearer ${TOKEN}`)
    bodies.push(await request.clone().text())
    const body = parseWorkspaceOfflineSetupReport(await request.json())
    expect(body.collectorID).toBe(COLLECTOR_ID)
    expect(body.receipt).toEqual(local.receipt)
    expect(body.setup.manifest.path).toBe("package.json")
    expect(body.setup.lockfile.path).toBe("bun.lock")
    expect(JSON.stringify(body)).not.toContain(TOKEN)
    expect(new TextEncoder().encode(JSON.stringify(body)).byteLength).toBeLessThanOrEqual(WORKSPACE_OFFLINE_SETUP_REPORT_MAX_BYTES)
    return Response.json({ requestID: local.receipt.request.requestID, reportSHA256: workspaceOfflineSetupReportSHA256(body), reportedAt: 3000 }, { status: 201 })
  }
  const result = await runWorkspaceCheck(baseArgs(local.directory), options(fetcher, dockerCalls))
  expect(result.exitCode).toBe(0)
  expect(JSON.parse(result.stdout)).toMatchObject({ reported: true, ack: { requestID: local.receipt.request.requestID, reportedAt: 3000 } })
  const replay = await runWorkspaceCheck(baseArgs(local.directory), options(fetcher, dockerCalls))
  expect(replay.exitCode).toBe(0)
  expect(calls).toHaveLength(2)
  expect(bodies[1]).toBe(bodies[0])
  expect(dockerCalls).toEqual([])
  expect(await readdir(local.directory)).toEqual(beforeFiles)
  expect(await readFile(join(local.directory, "snapshot.json"))).toEqual(beforeSnapshot)
  expect(await readFile(join(local.directory, "receipt.json"))).toEqual(beforeReceipt)
})

test("missing collector authentication refuses before local read or transport", async () => {
  const local = await evidence()
  let called = false
  const result = await runWorkspaceCheck(baseArgs(local.directory), {
    collectorToken: "", collectorID: COLLECTOR_ID, fetcher: async () => { called = true; return Response.json({}) },
  })
  expect(result.exitCode).toBe(1)
  expect(result.stderr).toContain("CHECK_COLLECTOR_TOKEN")
  expect(called).toBe(false)
})

test("invalid retained snapshot refuses without posting", async () => {
  const local = await evidence()
  await writeFile(join(local.directory, "snapshot.json"), "not the retained snapshot")
  let called = false
  const result = await runWorkspaceCheck(baseArgs(local.directory), options(async () => { called = true; return Response.json({}) }))
  expect(result.exitCode).toBe(1)
  expect(result.stderr).toContain("Local setup evidence is invalid")
  expect(called).toBe(false)
})

test("invalid local receipt checksum refuses without posting", async () => {
  const local = await evidence()
  await writeFile(join(local.directory, "receipt-sha256.json"), JSON.stringify({ sha256: "0".repeat(64) }))
  let called = false
  const result = await runWorkspaceCheck(baseArgs(local.directory), options(async () => { called = true; return Response.json({}) }))
  expect(result.exitCode).toBe(1)
  expect(result.stderr).toContain("Local setup evidence is invalid")
  expect(called).toBe(false)
})

test("mismatched acknowledgements and forbidden statuses are classified without echoing server bodies", async () => {
  const local = await evidence()
  const wrongAcks = [
    { requestID: freshID, reportSHA256: "a".repeat(64), reportedAt: 3000 },
    { requestID: local.receipt.request.requestID, reportSHA256: "a".repeat(64), reportedAt: 3000 },
  ]
  for (const ack of wrongAcks) {
    const result = await runWorkspaceCheck(baseArgs(local.directory), options(async () => Response.json(ack)))
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain("acknowledgement")
  }
  for (const [status, message] of [[401, "authentication failed"], [403, "not permitted"], [409, "did not match"]] as const) {
    const result = await runWorkspaceCheck(baseArgs(local.directory), options(async () => new Response("PRIVATE SERVER DETAIL", { status })))
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain(message)
    expect(result.stderr).not.toContain("PRIVATE SERVER DETAIL")
  }
})
