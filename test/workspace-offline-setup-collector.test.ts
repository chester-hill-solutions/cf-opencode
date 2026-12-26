import { beforeEach, describe, expect, it } from "vitest"
import { env, runInDurableObject } from "cloudflare:test"
import worker from "../src/index"
import type { Env } from "../src/env"
import { ConversationStore } from "../src/state"
import { checkCollectorConfig, handleCheckCollectorRequest } from "../src/workspace-check-collector"
import { verifyWorkspaceCheckSnapshot, workspaceCheckObjectOID } from "../src/workspace-check-snapshot"
import { streamWorkspaceCheckSnapshot, WORKSPACE_CHECK_BYTES_HEADER, WORKSPACE_CHECK_DIGEST_HEADER, WORKSPACE_CHECK_FORMAT_HEADER, WORKSPACE_CHECK_STREAM_FORMAT } from "../src/workspace-check-stream"
import {
  parseWorkspaceOfflineSetupReport, workspaceOfflineSetupEvidence, workspaceOfflineSetupReportSHA256,
  WORKSPACE_OFFLINE_SETUP_REPORTS_SEGMENT,
} from "../src/workspace-offline-setup-report"
import { WORKSPACE_OFFLINE_SETUP_LOCKFILE, WORKSPACE_OFFLINE_SETUP_MANIFEST, WORKSPACE_OFFLINE_SETUP_ARGV, workspaceOfflineSetupInputs } from "../src/workspace-offline-setup"
import { runtimeCache } from "./helpers/runtime-cache"
import { defaultConversationKey, defaultTenantAuth } from "./helpers/tenant-api-key"

const collectorToken = "host-only-offline-setup-token-0123456789"
const collectorID = "22222222-2222-4222-8222-222222222222"
const ordinaryImage = `sha256:${"1".repeat(64)}`
const setupImage = `sha256:${"2".repeat(64)}`
const machinePin = "f".repeat(64)
const collectorConfig = {
  CHECK_COLLECTOR_TOKEN: collectorToken, CHECK_COLLECTOR_ID: collectorID,
  CHECK_RUNNER_IMAGE_ID: ordinaryImage, CHECK_SETUP_IMAGE_ID: setupImage,
  CHECK_RUNNER_PLATFORM: "linux/amd64", CHECK_RUNNER_TIMEOUT_MS: "1000",
  CHECK_RUNNER_MACHINE_IDENTITY_SHA256: machinePin, CHECK_SLACK_CHANNEL_ID: "CSETUPTEST",
  OPERATOR_TOKEN: "api-token-kept-distinct-0123456789", MCP_ENABLED: "true",
}
const hostHeaders = { authorization: `Bearer ${collectorToken}`, "content-type": "application/json" }
const enc = new TextEncoder()
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))

async function source(binding: Record<string, unknown>) {
  const entries: { path: string; oid: string; bytes: Uint8Array }[] = []
  for (const [path, content] of [["package.json", WORKSPACE_OFFLINE_SETUP_MANIFEST], ["bun.lock", WORKSPACE_OFFLINE_SETUP_LOCKFILE]] as const) {
    const bytes = enc.encode(content), oid = await workspaceCheckObjectOID("blob", bytes, "SHA-1")
    entries.push({ path, oid, bytes })
  }
  const treeBytes = entries.sort((left, right) => left.path.localeCompare(right.path)).map(({ path, oid }) => {
    const prefix = enc.encode(`100644 ${path}\0`), id = Uint8Array.from(oid.match(/../g) ?? [], value => parseInt(value, 16))
    return Uint8Array.from([...prefix, ...id])
  })
  const tree = new Uint8Array(treeBytes.reduce((size, entry) => size + entry.length, 0))
  let offset = 0
  for (const entry of treeBytes) { tree.set(entry, offset); offset += entry.length }
  const treeOID = await workspaceCheckObjectOID("tree", tree, "SHA-1")
  const commit = enc.encode(`tree ${treeOID}\nauthor Fixture <f@example.invalid> 1 +0000\ncommitter Fixture <f@example.invalid> 1 +0000\n\nsetup fixture\n`)
  const commitOID = await workspaceCheckObjectOID("commit", commit, "SHA-1")
  return {
    schemaVersion: 1, mode: "committed_only", worktreeChanges: "unverified", workspaceRepository: binding,
    commit: commitOID, tree: treeOID,
    objects: [
      { oid: commitOID, type: "commit", contentBase64: b64(commit) },
      { oid: treeOID, type: "tree", contentBase64: b64(tree) },
      ...entries.map(entry => ({ oid: entry.oid, type: "blob", contentBase64: b64(entry.bytes) })),
    ],
  }
}

function api(key: string, body: unknown, auth = hostHeaders, configuration: Partial<Env> = collectorConfig) {
  return worker.fetch(new Request(`https://harness.test/api/check-collector/conversations/${encodeURIComponent(key)}/${WORKSPACE_OFFLINE_SETUP_REPORTS_SEGMENT}`, {
    method: "POST", headers: auth, body: JSON.stringify(body),
  }), { ...env, ...configuration } as Env, { waitUntil() {} } as unknown as ExecutionContext)
}

async function fixture(key: string) {
  return runInDurableObject(env.CONVERSATION.getByName(key), async (instance, state) => {
    Object.assign(Reflect.get(instance, "env"), collectorConfig)
    const store = new ConversationStore(state.storage)
    const selection = await store.selectWorkspaceRepository({ repository: "https://github.com/example/offline-setup", baseBranch: "main", workingBranch: "task/offline-setup" }, crypto.randomUUID())
    if (!selection.binding) throw new Error("fixture repository not selected")
    const binding = { ...selection.binding, status: "bound" as const, baseCommit: "a".repeat(40) }
    await store.acknowledgeWorkspaceRepository(binding)
    const rawSnapshot = await source(binding)
    const verified = await verifyWorkspaceCheckSnapshot(rawSnapshot)
    const inputs = await workspaceOfflineSetupInputs(verified)
    const stream = streamWorkspaceCheckSnapshot(verified)
    const runtimeCalls: string[] = []
    instance.transport = () => ({ async fetch(input) {
      const path = new URL(input instanceof Request ? input.url : input).pathname
      runtimeCalls.push(path)
      if (path === "/workspace/checks/head") return Response.json({ ...verified, objects: undefined })
      if (path === "/workspace/checks/snapshot") return new Response(stream.body, { headers: {
        [WORKSPACE_CHECK_BYTES_HEADER]: String(stream.bytes), [WORKSPACE_CHECK_DIGEST_HEADER]: verified.snapshotSHA256,
        [WORKSPACE_CHECK_FORMAT_HEADER]: WORKSPACE_CHECK_STREAM_FORMAT,
      } })
      throw new Error(`Unexpected runtime operation ${path}`)
    } })
    await Reflect.get(instance, "controlPlane").token()
    const transport = instance.transport
    if (!transport) throw new Error("fixture transport missing")
    runtimeCache(instance).markVerified(transport(4000), "offline-setup-fixture", true)
    const request = { requestID: crypto.randomUUID(), expectedBindingID: binding.bindingID, commitOID: verified.commit,
      argv: [...WORKSPACE_OFFLINE_SETUP_ARGV], imageID: setupImage, timeoutMs: 1000 }
    const checks = Reflect.get(instance, "workspaceChecks")
    const exported = await checks.create(request)
    if (exported.status !== 201) throw new Error(`fixture check export failed: ${exported.status}`)
    const intent = (await checks.list())[0]
    if (!intent) throw new Error("fixture did not retain an exact check intent")
    return { binding, intent, requestID: intent.requestID, inputs, runtimeCalls, get storage() { return state.storage } }
  })
}

function reportFor(f: Awaited<ReturnType<typeof fixture>>) {
  const now = Date.now(), intent = f.intent
  if (!intent.source) throw new Error("fixture intent lacks source")
  const empty = { sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", bytes: 0, capturedBytes: 0, truncated: false }
  const report = {
    collectorID,
    receipt: {
      schemaVersion: 1, mode: "committed_only", provenance: "local_operator",
      request: { requestID: intent.requestID, expectedBindingID: intent.expectedBindingID, commitOID: intent.commitOID,
        argv: intent.argv, imageID: setupImage, timeoutMs: intent.timeoutMs },
      binding: intent.binding, treeOID: intent.source.treeOID, sourceSHA256: intent.source.sourceSHA256, platform: "linux/amd64",
      startedAt: now, finishedAt: now, outcome: "passed", exitCode: 0, cleanupConfirmed: true,
      freshness: { before: "matched", after: "matched" }, worktreeChanges: "unverified", baselineChecks: "not_run",
      testOrConfigChanges: "not_evaluated", logs: { stdout: empty, stderr: empty },
    },
    setup: workspaceOfflineSetupEvidence({
      manifestSHA256: f.inputs.manifestSHA256,
      lockfileSHA256: f.inputs.lockfileSHA256,
    }),
  }
  return parseWorkspaceOfflineSetupReport(report)
}

beforeEach(async () => { await runInDurableObject(env.SETTINGS.getByName("tenant:default:agent:default"), async (_instance, state) => state.storage.deleteAll()) })

describe("host-only offline setup receipt intake", () => {
  it("retains exact setup evidence idempotently without creating check execution or global ownership", async () => {
    const key = defaultConversationKey(`offline-setup-report:${crypto.randomUUID()}`)
    const f = await fixture(key), report = reportFor(f)
    const beforeAlarm = await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, state) => state.storage.getAlarm())
    const first = await api(key, report)
    expect(first.status).toBe(200)
    const ack = await first.json() as Record<string, unknown>
    expect(Object.keys(ack).sort()).toEqual(["reportSHA256", "reportedAt", "requestID"])
    expect(ack).toMatchObject({ requestID: f.requestID, reportSHA256: expect.stringMatching(/^[a-f0-9]{64}$/), reportedAt: expect.any(Number) })
    expect(JSON.stringify(ack)).not.toContain("stdout")
    const replay = await api(key, report)
    expect(replay.status).toBe(200)
    expect(await replay.json()).toEqual(ack)

    const mismatch = structuredClone(report)
    mismatch.receipt.outcome = "failed"
    mismatch.receipt.exitCode = 1
    expect((await api(key, mismatch)).status).toBe(409)
    expect((await api(key, report, { authorization: `Bearer ${collectorToken}`, "content-type": "application/json" }, { ...collectorConfig, CHECK_SETUP_IMAGE_ID: undefined })).status).toBe(503)
    expect((await api(key, report, { authorization: `Bearer ${collectorToken}`, "content-type": "application/json" }, { ...collectorConfig, CHECK_SETUP_IMAGE_ID: ordinaryImage })).status).toBe(403)
    expect((await api(`missing:${key}`, report)).status).toBe(404)
    expect((await api(key, { invalid: true })).status).toBe(400)
    expect((await api(key, report, { authorization: `Bearer ${collectorToken}`, "content-type": "application/json" }, { ...collectorConfig, OPERATOR_TOKEN: collectorToken })).status).toBe(503)
    const machineExecution = JSON.parse(JSON.stringify(report)) as { receipt: Record<string, unknown> }
    machineExecution.receipt.machineExecution = {}
    expect((await api(key, machineExecution)).status).toBe(400)
    const staleSource = structuredClone(report)
    staleSource.receipt.sourceSHA256 = "b".repeat(64)
    expect((await api(key, staleSource)).status).toBe(409)
    const ordinaryAPI = await api(key, report, { authorization: `Bearer ${collectorConfig.OPERATOR_TOKEN}`, "content-type": "application/json" })
    expect(ordinaryAPI.status).toBe(401)
    expect(f.runtimeCalls).toEqual(["/workspace/checks/snapshot"])

    const pinBefore = await runInDurableObject(env.CONVERSATION.getByName(key), async instance => Reflect.get(instance, "checkDispatcher").offlineSetupPin())
    expect(pinBefore).toEqual({ imageID: setupImage, platform: "linux/amd64" })
    const reviewURL = `https://harness.test/api/conversations/${encodeURIComponent(key)}/workspace/review`
    const reviewAuth = await defaultTenantAuth(env)
    const readReview = () => worker.fetch(new Request(reviewURL, { headers: reviewAuth }),
      { ...env, ...collectorConfig } as Env, { waitUntil() {} } as unknown as ExecutionContext)
    const reviewResponse = await readReview()
    expect(reviewResponse.status).toBe(200)
    const review = await reviewResponse.json() as { checks: unknown[]; offlineSetup: Array<Record<string, unknown>> }
    expect(review.checks).toEqual([])
    expect(review.offlineSetup).toHaveLength(1)
    expect(review.offlineSetup[0]).toMatchObject({ requestID: f.requestID, comparison: "matches", checker: "matches", verified: true })
    const pinRotated = await runInDurableObject(env.CONVERSATION.getByName(key), async instance => {
      Object.assign(Reflect.get(instance, "env"), { CHECK_SETUP_IMAGE_ID: ordinaryImage })
      return Reflect.get(instance, "checkDispatcher").offlineSetupPin()
    })
    expect(pinRotated).toEqual({ imageID: ordinaryImage, platform: "linux/amd64" })
    const rotatedReview = await readReview()
    expect(await rotatedReview.json()).toMatchObject({ offlineSetup: [{ requestID: f.requestID, comparison: "matches", checker: "different", verified: false }] })
    const pinRemoved = await runInDurableObject(env.CONVERSATION.getByName(key), async instance => {
      Object.assign(Reflect.get(instance, "env"), { CHECK_SETUP_IMAGE_ID: undefined })
      return Reflect.get(instance, "checkDispatcher").offlineSetupPin()
    })
    expect(pinRemoved).toBeUndefined()
    const retained = await runInDurableObject(env.CONVERSATION.getByName(key), async (instance, state) => {
      const checks = Reflect.get(instance, "workspaceChecks")
      const dispatcher = Reflect.get(instance, "checkDispatcher")
      return { reports: await checks.listOfflineSetupReports(), execution: await dispatcher.get(f.requestID), alarm: await state.storage.getAlarm(), paths: [...(await state.storage.list()).keys()] }
    })
    expect(retained.reports).toHaveLength(1)
    expect(retained.reports[0]).toMatchObject({ report, ack })
    expect(retained.execution).toBeUndefined()
    expect(retained.alarm).toBe(beforeAlarm)
    expect(retained.paths.some(path => String(path).startsWith("workspaceCheckExecution:"))).toBe(false)
    expect(f.runtimeCalls).toEqual(["/workspace/checks/snapshot", "/workspace/checks/head", "/workspace/checks/head"])
    const globalOwner = await env.SETTINGS.getByName("tenant:default:agent:default").fetch("https://settings/check-collector-owner")
    expect(await globalOwner.json()).toMatchObject({ owner: null })
  })

  it("validates raw acknowledgement identity and keeps MCP alias rules local to setup reports", async () => {
    const report = reportFor(await fixture(defaultConversationKey(`offline-setup-proxy:${crypto.randomUUID()}`)))
    const ack = { requestID: report.receipt.request.requestID, reportSHA256: workspaceOfflineSetupReportSHA256(report), reportedAt: Date.now() }
    let actorAck = ack
    const seen: string[] = []
    const setupEnv = {
      ...env, ...collectorConfig, CHECK_RUNNER_IMAGE_ID: undefined,
      CONVERSATION: { getByName: (key: string) => ({
        fetch: async (url: string, options: RequestInit) => {
          seen.push(key, new URL(url).pathname, String(options.body))
          return Response.json(actorAck)
        },
      }) },
    } as unknown as Env
    const path = `/api/check-collector/conversations/portable%3Afixture/${WORKSPACE_OFFLINE_SETUP_REPORTS_SEGMENT}`
    const send = (config: Env) => handleCheckCollectorRequest(new Request("https://harness.test" + path, {
      method: "POST", headers: hostHeaders, body: JSON.stringify(report),
    }), config, path)

    const accepted = await send(setupEnv)
    expect(accepted.status).toBe(200)
    expect(await accepted.json()).toEqual(ack)
    expect(seen).toEqual(["portable:fixture", `/workspace/check-collector/${WORKSPACE_OFFLINE_SETUP_REPORTS_SEGMENT}`, JSON.stringify(report)])
    actorAck = { ...ack, reportSHA256: "c".repeat(64) }
    expect((await send(setupEnv)).status).toBe(503)

    const alias = { ...setupEnv, CHECK_RUNNER_IMAGE_ID: ordinaryImage, OPERATOR_TOKEN: collectorToken, MCP_ENABLED: undefined }
    expect(() => checkCollectorConfig(alias)).toThrow("Check collector is not configured")
    expect((await send(alias)).status).toBe(503)
    expect(seen).toHaveLength(6)
  })
})
