import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import { env, runInDurableObject } from "cloudflare:test"
import { beforeAll, expect, it } from "vitest"
import worker from "../src/index"
import type { Env } from "../src/env"
import { ConversationStore } from "../src/state"
import { parseWorkspaceCheckIntent, type WorkspaceCheckIntent } from "../src/workspace-check"
import { verifyWorkspaceCheckSnapshot, workspaceCheckObjectOID } from "../src/workspace-check-snapshot"
import { streamWorkspaceCheckSnapshot, WORKSPACE_CHECK_BYTES_HEADER, WORKSPACE_CHECK_DIGEST_HEADER, WORKSPACE_CHECK_FORMAT_HEADER, WORKSPACE_CHECK_STREAM_FORMAT } from "../src/workspace-check-stream"
import { parseWorkspaceProjectSetupReport, workspaceProjectSetupApprovalSHA256, workspaceProjectSetupArgv, workspaceProjectSetupInventory,
  workspaceProjectSetupReportSHA256, type WorkspaceProjectSetupApproval } from "../src/workspace-project-setup-report"
import type { WorkspaceRepositoryReceipt } from "../src/workspace-repository"
import type { WorkspaceReview } from "../src/workspace-review"
import { runtimeCache } from "./helpers/runtime-cache"
import { defaultConversationKey, defaultTenantKey } from "./helpers/tenant-api-key"

const collector = "22222222-2222-4222-8222-222222222222"
let apiToken = ""
beforeAll(async () => { apiToken = await defaultTenantKey(env) })
const hostToken = "project-work-host-token-fixture-123456"
const operatorToken = "project-work-operator-token-fixture"
const config = { CHECK_COLLECTOR_ID: collector, CHECK_COLLECTOR_TOKEN: hostToken, CHECK_RUNNER_PLATFORM: "linux/amd64", OPERATOR_TOKEN: operatorToken }
const manifest = '{"name":"work-setup","dependencies":{"example":"1.2.3"}}\n'
const lockfile = '{"lockfileVersion":2,"configVersion":1,"workspaces":{"":{"name":"work-setup","dependencies":{"example":"1.2.3"}}},"packages":{"example":["example@1.2.3","",{},"sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=="]}}\n'
const hash = (value: string) => createHash("sha256").update(value).digest("hex")

async function checkedSnapshot(binding: WorkspaceRepositoryReceipt, atBase: boolean) {
  const blob = async (content: string) => ({ oid: await workspaceCheckObjectOID("blob", Buffer.from(content), "SHA-1"), type: "blob", contentBase64: Buffer.from(content).toString("base64") })
  const [manifestBlob, lockBlob] = await Promise.all([blob(manifest), blob(lockfile)])
  const tree = Buffer.concat([Buffer.from("100644 bun.lock\0"), Buffer.from(lockBlob.oid, "hex"),
    Buffer.from("100644 package.json\0"), Buffer.from(manifestBlob.oid, "hex")])
  const treeOID = await workspaceCheckObjectOID("tree", tree, "SHA-1")
  const commit = Buffer.from(`tree ${treeOID}\nauthor Work Fixture <fixture@example.invalid> 1 +0000\ncommitter Work Fixture <fixture@example.invalid> 1 +0000\n\nWork setup fixture\n`)
  const commitOID = await workspaceCheckObjectOID("commit", commit, "SHA-1")
  const workspaceRepository = atBase ? { ...binding, baseCommit: commitOID } : binding
  const snapshot = await verifyWorkspaceCheckSnapshot({ schemaVersion: 1, mode: "committed_only", worktreeChanges: "unverified", workspaceRepository,
    commit: commitOID, tree: treeOID, objects: [manifestBlob, lockBlob, { oid: commitOID, type: "commit", contentBase64: commit.toString("base64") },
      { oid: treeOID, type: "tree", contentBase64: tree.toString("base64") }] })
  return { snapshot, inputs: { manifestOID: manifestBlob.oid, lockfileOID: lockBlob.oid } }
}

async function fixture(key: string, atBase = false) {
  return runInDurableObject(env.CONVERSATION.getByName(key), async (instance, state) => {
    const store = new ConversationStore(state.storage)
    const selection = await store.selectWorkspaceRepository({ repository: "https://github.com/example/work-project", baseBranch: "main", workingBranch: "task/setup" }, crypto.randomUUID())
    if (!selection.binding) throw new Error("fixture binding missing")
    const { snapshot, inputs } = await checkedSnapshot({ ...selection.binding, status: "bound", baseCommit: "a".repeat(40) }, atBase)
    const binding = snapshot.workspaceRepository
    await store.acknowledgeWorkspaceRepository(binding)
    const approval: WorkspaceProjectSetupApproval = { schemaVersion: 1, inputs, inventory: workspaceProjectSetupInventory([{ name: "example", version: "1.2.3" }]),
      profile: { schemaVersion: 1, source: { repository: binding.repository, commit: snapshot.commit, tree: snapshot.tree,
        manifestSHA256: hash(manifest), lockfileSHA256: hash(lockfile) }, checker: { imageID: "sha256:" + "e".repeat(64), platform: "linux/amd64", bunVersion: "1.4.5" },
        registry: "https://registry.npmjs.org", cache: { bytes: 5000, sha256: "c".repeat(64) } } }
    Object.assign(Reflect.get(instance, "env"), config, { CHECK_PROJECT_SETUP_APPROVAL: JSON.stringify(approval) })
    const runtimeCalls: string[] = []
    let observedTree = snapshot.tree
    instance.transport = () => ({ async fetch(input) {
      const path = new URL(input instanceof Request ? input.url : input).pathname
      runtimeCalls.push(path)
      if (path === "/workspace/checks/head") return Response.json({ ...snapshot, tree: observedTree, objects: undefined })
      if (path === "/workspace/checks/snapshot") {
        const stream = streamWorkspaceCheckSnapshot(snapshot)
        return new Response(stream.body, { headers: { [WORKSPACE_CHECK_BYTES_HEADER]: String(stream.bytes), [WORKSPACE_CHECK_DIGEST_HEADER]: snapshot.snapshotSHA256,
          [WORKSPACE_CHECK_FORMAT_HEADER]: WORKSPACE_CHECK_STREAM_FORMAT } })
      }
      throw new Error(`Unexpected project setup runtime operation ${path}`)
    } })
    await Reflect.get(instance, "controlPlane").token()
    runtimeCache(instance).markVerified(instance.transport(4000), "work-project-setup-fixture", true)
    return { binding, snapshot, approval, runtimeCalls, changeTree() { observedTree = "f".repeat(40) } }
  })
}

function call(path: string, token: string, data?: unknown, approval?: WorkspaceProjectSetupApproval) {
  const settings = { ...env, ...config, ...(approval ? { CHECK_PROJECT_SETUP_APPROVAL: JSON.stringify(approval) } : {}) } as Env
  return worker.fetch(new Request(`https://harness.test/api/${path}`, {
    method: data === undefined ? "GET" : "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  }), settings, { waitUntil() {} } as unknown as ExecutionContext)
}

const api = (key: string, path: string, data?: unknown, token = apiToken) => call(`conversations/${encodeURIComponent(key)}/workspace/${path}`, token, data)
const postReport = (key: string, approval: WorkspaceProjectSetupApproval, data: unknown, token = hostToken) =>
  call(`check-collector/conversations/${encodeURIComponent(key)}/project-setup-receipts`, token, data, approval)

function reportFor(intent: WorkspaceCheckIntent, approval: WorkspaceProjectSetupApproval) {
  if (!intent.source) throw new Error("fixture export unavailable")
  const now = Date.now()
  return parseWorkspaceProjectSetupReport({ schemaVersion: 2, collectorID: collector, approval,
    receipt: { requestID: intent.requestID, approvalSHA256: workspaceProjectSetupApprovalSHA256(approval), binding: intent.binding,
      commitOID: intent.commitOID, treeOID: intent.source.treeOID, sourceSHA256: intent.source.sourceSHA256, startedAt: now, finishedAt: now,
      outcome: "passed", exitCode: 0, cleanupConfirmed: true, freshness: { before: "matched", after: "matched" }, inventory: approval.inventory } })
}

async function exportWork(key: string, f: Awaited<ReturnType<typeof fixture>>) {
  const requestID = crypto.randomUUID(), approvalSHA256 = workspaceProjectSetupApprovalSHA256(f.approval)
  const body = { requestID, expectedBindingID: f.binding.bindingID, approvalSHA256 }
  const raw = { requestID, expectedBindingID: f.binding.bindingID, commitOID: f.snapshot.commit, argv: workspaceProjectSetupArgv(approvalSHA256),
    imageID: f.approval.profile.checker.imageID, timeoutMs: 120_000 }
  expect((await api(key, "checks", raw)).status).toBe(409)
  expect((await api(key, "checks/project-setup/", body, "retired-mcp-token")).status).toBe(401)
  expect((await api(key, "checks/project-setup", { ...body, approvalSHA256: "d".repeat(64) }, operatorToken)).status).toBe(409)
  expect(f.runtimeCalls).toEqual([])
  const response = await api(key, "checks/project-setup", body, operatorToken)
  const exported = await response.json() as { workspaceCheck: unknown }
  expect(response.status, JSON.stringify(exported)).toBe(201)
  const intent = parseWorkspaceCheckIntent(exported.workspaceCheck)
  expect(intent).toMatchObject(raw)
  expect((await api(key, "checks/project-setup", body, operatorToken)).status).toBe(200)
  const source = await api(key, `checks/${requestID}/source`)
  expect((await verifyWorkspaceCheckSnapshot(await source.json())).snapshotSHA256).toBe(f.snapshot.snapshotSHA256)
  expect(await (await api(key, `checks/${requestID}/freshness`)).json()).toMatchObject({ status: "current", observedTreeOID: f.snapshot.tree })
  return intent
}

it("retains one exact host-reported project setup from a Work export, separate from ordinary checks", async () => {
  const key = defaultConversationKey(`project-setup:${crypto.randomUUID()}`), f = await fixture(key), intent = await exportWork(key, f)
  const report = reportFor(intent, f.approval)
  expect((await postReport(key, f.approval, { profile: f.approval.profile, outcome: "passed" })).status).toBe(400)
  expect((await postReport(key, f.approval, report, apiToken)).status).toBe(401)
  expect((await postReport(`different:${key}`, f.approval, report)).status).toBe(404)
  const forged = { ...report, receipt: { ...report.receipt, sourceSHA256: "f".repeat(64) } }
  expect((await postReport(key, f.approval, forged)).status).toBe(409)
  const rebound = { ...report, receipt: { ...report.receipt, binding: { ...report.receipt.binding, bindingID: crypto.randomUUID() } } }
  expect((await postReport(key, f.approval, rebound)).status).toBe(409)
  const response = await postReport(key, f.approval, report)
  expect(response.status).toBe(200)
  const ack = await response.json()
  expect(ack).toMatchObject({ requestID: intent.requestID, reportSHA256: workspaceProjectSetupReportSHA256(report) })
  expect(await (await postReport(key, f.approval, report)).json()).toEqual(ack)
  expect((await postReport(key, f.approval, { ...report, receipt: { ...report.receipt, finishedAt: report.receipt.finishedAt + 1 } })).status).toBe(409)
  expect(f.runtimeCalls).toEqual(["/workspace/checks/snapshot", "/workspace/checks/head"])

  const review = async () => (await (await api(key, "review")).json()) as WorkspaceReview
  expect(await review()).toMatchObject({ checks: [], projectSetup: [{ requestID: intent.requestID, verified: true, comparison: "matches", approval: "matches" }] })
  const summaryQuery = new URLSearchParams({ bindingID: f.binding.bindingID, base: f.binding.baseCommit, commit: f.snapshot.commit, tree: f.snapshot.tree })
  const summary = await api(key, `review/summary?${summaryQuery}`)
  expect(summary.status).toBe(200)
  const summaryText = await summary.text()
  expect(summaryText).toContain("No current authoritative check result matches this exact commit and tree.")
  expect(summaryText).not.toContain(intent.requestID)
  f.changeTree()
  expect(await review()).toMatchObject({ projectSetup: [{ requestID: intent.requestID, verified: false, comparison: "different" }] })
  await runInDurableObject(env.CONVERSATION.getByName(key), async (instance, state) => {
    const rotated = { ...f.approval, profile: { ...f.approval.profile, cache: { ...f.approval.profile.cache, sha256: "0".repeat(64) } } }
    Object.assign(Reflect.get(instance, "env"), { CHECK_PROJECT_SETUP_APPROVAL: JSON.stringify(rotated) })
    expect((await state.storage.list({ prefix: "workspaceProjectSetupReport:" })).size).toBe(1)
    expect((await state.storage.list({ prefix: "workspaceCheckExecution:" })).size).toBe(0)
  })
  expect(await review()).toMatchObject({ projectSetup: [{ requestID: intent.requestID, verified: false, approval: "different" }] })
})

it("refuses to export when the verified root blob bytes differ from their approved digest", async () => {
  const key = defaultConversationKey(`project-setup-wrong-input:${crypto.randomUUID()}`), f = await fixture(key)
  const approval = { ...f.approval, profile: { ...f.approval.profile, source: { ...f.approval.profile.source, lockfileSHA256: "f".repeat(64) } } }
  await runInDurableObject(env.CONVERSATION.getByName(key), async instance => {
    Object.assign(Reflect.get(instance, "env"), { CHECK_PROJECT_SETUP_APPROVAL: JSON.stringify(approval) })
  })
  const requestID = crypto.randomUUID()
  const response = await api(key, "checks/project-setup", { requestID, expectedBindingID: f.binding.bindingID, approvalSHA256: workspaceProjectSetupApprovalSHA256(approval) }, operatorToken)
  expect(response.status).toBe(503)
  expect((await api(key, `checks/${requestID}/source`)).status).toBe(409)
  expect(await (await api(key, "review")).json()).toMatchObject({ checks: [] })
})

it("refuses a report from a recorded-base intent even when base and working head coincide", async () => {
  const key = defaultConversationKey(`project-setup-base-intent:${crypto.randomUUID()}`), f = await fixture(key, true)
  const intent = await exportWork(key, f), report = reportFor(intent, f.approval)
  expect(intent.binding.baseCommit).toBe(intent.commitOID)
  await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, state) => {
    await state.storage.put(`workspaceCheck:${intent.requestID}`, { ...intent, target: "bound_base" })
  })
  const response = await postReport(key, f.approval, report)
  expect(response.status).toBe(409)
  expect(JSON.stringify(await response.json())).toContain("PROJECT_SETUP_INTENT_MISMATCH")
  await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, state) => {
    expect((await state.storage.list({ prefix: "workspaceProjectSetupReport:" })).size).toBe(0)
  })
})
