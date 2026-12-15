import assert from "node:assert/strict"
import { randomBytes, randomUUID } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readWorkspaceCheckSnapshot } from "../workspace-check-snapshot"
import { parseWorkspaceCheckIntent, type WorkspaceCheckIntent } from "../src/workspace-check"
import { verifyWorkspaceCheckSnapshot, workspaceCheckTreeEntries, type VerifiedWorkspaceCheckSnapshot } from "../src/workspace-check-snapshot"
import { streamWorkspaceCheckSnapshot, WORKSPACE_CHECK_BYTES_HEADER, WORKSPACE_CHECK_DIGEST_HEADER,
  WORKSPACE_CHECK_FORMAT_HEADER, WORKSPACE_CHECK_STREAM_FORMAT } from "../src/workspace-check-stream"
import {
  parseWorkspaceProjectSetupApproval, parseWorkspaceProjectSetupReport, workspaceProjectSetupApprovalSHA256,
  workspaceProjectSetupArgv, workspaceProjectSetupInventory, workspaceProjectSetupReportSHA256,
  WORKSPACE_PROJECT_SETUP_INTENTS_SEGMENT, WORKSPACE_PROJECT_SETUP_REPORTS_SEGMENT, WORKSPACE_PROJECT_SETUP_TIMEOUT_MS,
  type WorkspaceProjectSetupApproval, type WorkspaceProjectSetupReport,
} from "../src/workspace-project-setup-report"
import type { WorkspaceRepositoryReceipt } from "../src/workspace-repository"
import {
  prepareRatchetProjectCache, RATCHET_SETUP_EXPECTED_PACKAGE_COUNT, RATCHET_SETUP_REGISTRY, RATCHET_SETUP_SOURCE,
} from "./prepare-ratchet-project-cache"

const conversation = "tenant:default:agent:default:ratchet-native-work-fixture"
const encodedConversation = encodeURIComponent(conversation)
const workPath = `/api/conversations/${encodedConversation}/workspace/`
const reportPath = `/api/check-collector/conversations/${encodedConversation}/${WORKSPACE_PROJECT_SETUP_REPORTS_SEGMENT}`
const workingBranch = "work/ratchet-project-setup"
const fixtureToken = () => randomBytes(24).toString("hex")

function inputBlob(snapshot: VerifiedWorkspaceCheckSnapshot, name: string) {
  const tree = snapshot.objects.find(object => object.oid === snapshot.tree && object.type === "tree")
  assert(tree)
  const entry = workspaceCheckTreeEntries(Buffer.from(tree.contentBase64, "base64"), snapshot.tree.length).find(entry => entry.name === name)
  assert(entry?.mode === "100644")
  return entry.oid
}

function sourceResponse(snapshot: VerifiedWorkspaceCheckSnapshot) {
  const { body, bytes } = streamWorkspaceCheckSnapshot(snapshot)
  return new Response(body, { headers: { "content-type": "application/json", [WORKSPACE_CHECK_BYTES_HEADER]: String(bytes),
    [WORKSPACE_CHECK_DIGEST_HEADER]: snapshot.snapshotSHA256, [WORKSPACE_CHECK_FORMAT_HEADER]: WORKSPACE_CHECK_STREAM_FORMAT } })
}

function approvedIntent(requestID: string, approval: WorkspaceProjectSetupApproval, snapshot: VerifiedWorkspaceCheckSnapshot) {
  return parseWorkspaceCheckIntent({ requestID, expectedBindingID: snapshot.workspaceRepository.bindingID, commitOID: snapshot.commit,
    argv: workspaceProjectSetupArgv(workspaceProjectSetupApprovalSHA256(approval)), imageID: approval.profile.checker.imageID,
    timeoutMs: WORKSPACE_PROJECT_SETUP_TIMEOUT_MS, schemaVersion: 1, mode: "committed_only", binding: snapshot.workspaceRepository,
    status: "exported", checksNotRun: true, createdAt: Date.now(), source: { treeOID: snapshot.tree, sourceSHA256: snapshot.snapshotSHA256 },
    worktreeChanges: "unverified" })
}

function currentHead(intent: WorkspaceCheckIntent, snapshot: VerifiedWorkspaceCheckSnapshot) {
  return { requestID: intent.requestID, expectedBindingID: intent.expectedBindingID, commitOID: intent.commitOID,
    observedCommitOID: snapshot.commit, observedTreeOID: snapshot.tree, status: "current",
    mode: "committed_only", checksNotRun: true, worktreeChanges: "unverified" }
}

function expectProof(report: WorkspaceProjectSetupReport, expected: {
  approval: WorkspaceProjectSetupApproval; intent: WorkspaceCheckIntent; snapshot: VerifiedWorkspaceCheckSnapshot; collectorID: string
}) {
  const { approval, intent, snapshot, collectorID } = expected
  assert.deepEqual(report.approval, approval)
  assert.equal(report.collectorID, collectorID)
  const { receipt } = report
  assert.equal(receipt.requestID, intent.requestID)
  assert.deepEqual(receipt.binding, snapshot.workspaceRepository)
  assert.equal(receipt.commitOID, snapshot.commit)
  assert.equal(receipt.treeOID, snapshot.tree)
  assert.equal(receipt.sourceSHA256, snapshot.snapshotSHA256)
  assert.equal(receipt.approvalSHA256, workspaceProjectSetupApprovalSHA256(approval))
  assert.deepEqual(receipt.freshness, { before: "matched", after: "matched" })
  assert.deepEqual(receipt.inventory, approval.inventory)
  assert.equal(receipt.outcome, "passed")
  assert.equal(receipt.exitCode, 0)
  assert.equal(receipt.cleanupConfirmed, true)
}

function serveFixture(approval: WorkspaceProjectSetupApproval, snapshot: VerifiedWorkspaceCheckSnapshot) {
  const apiToken = fixtureToken(), operatorToken = fixtureToken(), collectorToken = fixtureToken(), collectorID = randomUUID()
  const seen: string[] = []
  const routes = new Map<string, (request: Request) => Response | Promise<Response>>()
  let intent: WorkspaceCheckIntent | undefined
  let ack: { requestID: string; reportSHA256: string; reportedAt: number } | undefined
  routes.set(`POST ${reportPath}`, async request => {
    assert(intent)
    seen.push("report")
    const report = parseWorkspaceProjectSetupReport(await request.json())
    expectProof(report, { approval, intent, snapshot, collectorID })
    const reportSHA256 = workspaceProjectSetupReportSHA256(report)
    if (ack) assert.equal(reportSHA256, ack.reportSHA256)
    ack ??= { requestID: intent.requestID, reportSHA256, reportedAt: Date.now() }
    return Response.json(ack)
  })
  routes.set(`GET ${workPath}repository`, () => {
    seen.push("binding")
    return Response.json({ workspaceRepository: snapshot.workspaceRepository })
  })
  routes.set(`POST ${workPath}${WORKSPACE_PROJECT_SETUP_INTENTS_SEGMENT}`, async request => {
    seen.push("intent")
    const payload = await request.json() as Record<string, unknown>
    assert.equal(typeof payload.requestID, "string")
    assert.deepEqual(payload, { requestID: payload.requestID, expectedBindingID: snapshot.workspaceRepository.bindingID,
      approvalSHA256: workspaceProjectSetupApprovalSHA256(approval) })
    const exported = approvedIntent(String(payload.requestID), approval, snapshot)
    intent = exported
    routes.set(`GET ${workPath}checks/${exported.requestID}/source`, () => {
      seen.push("source")
      return sourceResponse(snapshot)
    })
    routes.set(`GET ${workPath}checks/${exported.requestID}/freshness`, () => {
      seen.push("freshness")
      return Response.json(currentHead(exported, snapshot))
    })
    return Response.json({ workspaceCheck: exported }, { status: 201 })
  })
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const path = new URL(request.url).pathname
    const token = path === reportPath ? collectorToken : path.endsWith(WORKSPACE_PROJECT_SETUP_INTENTS_SEGMENT) ? operatorToken : apiToken
    if (request.headers.get("authorization") !== `Bearer ${token}`) return new Response("Unauthorized", { status: 401 })
    return routes.get(`${request.method} ${path}`)?.(request) ?? new Response("Unexpected fixture request", { status: 404 })
  } })
  return { server, seen, apiToken, operatorToken, collectorToken, collectorID, result: () => ack }
}

async function workCLI(args: string[], auth: Record<string, string>) {
  const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "workspace-project-setup-work.ts"), ...args], {
    env: { PATH: process.env.PATH, ...auth }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  })
  const [status, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  assert.equal(status, 0, `Work setup CLI returned ${status}\n${stderr}\n${stdout}`)
}

async function smoke(source: string, imageID: string, output: string, directory: string) {
  const binding: WorkspaceRepositoryReceipt = { schemaVersion: 1, status: "bound", bindingID: randomUUID(),
    baseBranch: "main", workingBranch, baseCommit: RATCHET_SETUP_SOURCE.commit, repository: RATCHET_SETUP_SOURCE.repository }
  const snapshot = await verifyWorkspaceCheckSnapshot(await readWorkspaceCheckSnapshot(source, binding, RATCHET_SETUP_SOURCE.commit))
  const prepared = await prepareRatchetProjectCache(source, directory)
  assert.equal(prepared.packages.length, RATCHET_SETUP_EXPECTED_PACKAGE_COUNT)
  const approval = parseWorkspaceProjectSetupApproval({
    schemaVersion: 1, profile: { schemaVersion: 1, source: RATCHET_SETUP_SOURCE, registry: RATCHET_SETUP_REGISTRY,
      checker: { imageID, platform: "linux/amd64", bunVersion: "1.4.5" }, cache: prepared.cache },
    inputs: { manifestOID: inputBlob(snapshot, "package.json"), lockfileOID: inputBlob(snapshot, "bun.lock") },
    inventory: workspaceProjectSetupInventory(prepared.packages),
  })
  const approvalFile = join(directory, "approval.json")
  const privateEvidence = join(directory, "work-evidence")
  await writeFile(approvalFile, JSON.stringify(approval), { flag: "wx", mode: 0o600 })
  const fixture = serveFixture(approval, snapshot)
  try {
    const target = ["--url", fixture.server.url.origin, "--conversation", conversation, "--out", privateEvidence, "--json"]
    await workCLI(["run-work", ...target, "--binding-id", binding.bindingID, "--profile", approvalFile, "--cache", prepared.artifact],
      { ABOITEAU_API_KEY: fixture.apiToken, OPERATOR_TOKEN: fixture.operatorToken })
    const report = ["report-work", ...target]
    const credentials = { CHECK_COLLECTOR_TOKEN: fixture.collectorToken, CHECK_COLLECTOR_ID: fixture.collectorID }
    await workCLI(report, credentials)
    await workCLI(report, credentials)
    assert.deepEqual(fixture.seen, ["binding", "intent", "source", "freshness", "freshness", "report", "report"])
    const receipt = fixture.result()
    assert(receipt)
    await writeFile(output, JSON.stringify({ schemaVersion: 1, provenance: "native_work_protocol_fixture", outcome: "passed",
      source: RATCHET_SETUP_SOURCE, sourceSHA256: snapshot.snapshotSHA256,
      inventory: approval.inventory, cache: approval.profile.cache, checker: approval.profile.checker, receipt }, null, 2) + "\n",
    { flag: "wx", mode: 0o600 })
    console.log(`Passed native Work project setup, snapshot verification and report replay with ${approval.inventory.count} dependencies`)
  } finally { fixture.server.stop(true) }
}

if (import.meta.main) {
  const { RATCHET_SOURCE, PROJECT_SETUP_IMAGE_ID, RATCHET_WORK_SMOKE_OUT } = process.env
  assert(RATCHET_SOURCE && PROJECT_SETUP_IMAGE_ID && RATCHET_WORK_SMOKE_OUT, "Set the pinned Ratchet source, checker image and native proof path.")
  const directory = await mkdtemp(join(tmpdir(), "aboiteau-ratchet-work-smoke-"))
  try { await smoke(RATCHET_SOURCE, PROJECT_SETUP_IMAGE_ID, RATCHET_WORK_SMOKE_OUT, directory) }
  finally { await rm(directory, { recursive: true, force: true }) }
}
