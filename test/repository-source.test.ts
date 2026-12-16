import { env, runInDurableObject } from "cloudflare:test"
import { afterEach, beforeAll, expect, it, vi } from "vitest"
// @ts-expect-error SQL fixture loaded as raw text
import migration from "../migrations/0002_auth_identity.sql?raw"
import { sha256Hex } from "../src/control-auth"
import { captureApprovedRepositorySource, readApprovedRepositorySource } from "../src/provider-channel/repository-admission"
import { repositoryBrokerRequest } from "../src/provider-channel/repository-broker"
import type { RepositoryHost } from "../src/provider-channel/repository-broker-authority"
import { recoverRepositoryCall } from "../src/provider-channel/repository-broker-calls"
import { pinRepositoryCheck } from "../src/provider-channel/repository-result"
import { repositorySourceWorkspaceDigest } from "../src/provider-channel/repository-source-snapshot"
import { channelModel } from "../src/provider-channel/types"
import { PROVIDER_PROXY_HOST, PROVIDER_PROXY_PATH } from "../src/provider-egress"
import { agentSettingsName } from "../src/vault"
import { workspacePatchHeader } from "../src/workspace-patch"
import { sourceCheckpointSHA256 } from "../src/workspace-source-checkpoint"
import { pilot } from "../integrations/harness/objective-spec"
import { boot, db, grant, prepareTenant } from "./helpers/repository-runtime"
import { applyMigration } from "./helpers/tenancy-schema"

const agent = { tenantID: "runtime", agentID: "bound" }
const settings = () => env.SETTINGS.getByName(agentSettingsName(agent))
const denied = /Repository broker unavailable/
const diff = new TextEncoder().encode('diff --git a/contract.json b/contract.json\n--- a/contract.json\n+++ b/contract.json\n@@ -1 +1 @@\n-{"unit":"cent","scale":100}\n+{"unit":"mill","scale":1000}\n')
const revision = { base: pilot.expectedBaseCommit, commit: "b".repeat(40), tree: "c".repeat(40) }

function patchBytes(overrides: Partial<typeof revision> = {}, body = diff, repository = pilot.repository) {
  const selected = { ...revision, ...overrides }
  const header = new TextEncoder().encode(workspacePatchHeader(repository, selected, body.byteLength))
  const bytes = new Uint8Array(header.byteLength + body.byteLength)
  bytes.set(header)
  bytes.set(body, header.byteLength)
  return bytes
}

beforeAll(async () => { await applyMigration(db, migration); await prepareTenant() })
afterEach(() => { vi.unstubAllGlobals() })

async function send(host: RepositoryHost, token: string, step: string) {
  const response = await repositoryBrokerRequest(host, new Request("http://" + PROVIDER_PROXY_HOST + PROVIDER_PROXY_PATH, {
    method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ model: channelModel, messages: [{ role: "user", content: "fixture-only-" + step }] }),
  }))
  expect(response.status).toBe(200)
  await response.arrayBuffer()
}

async function fixture() {
  const run = await grant()
  const { key, turnID } = run.current
  const stub = () => env.CONVERSATION.getByName(key)
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({
    choices: [{ message: { role: "assistant", content: "synthetic output" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
  })))
  const pin = await runInDurableObject(stub(), async (_, ctx) => {
    const { host, token } = await boot(run, ctx.storage)
    const pinned = await pinRepositoryCheck(host, "6".repeat(64), "a".repeat(64))
    for (const step of ["read", "patch", "finish"]) await send(host, token, step)
    await recoverRepositoryCall(host)
    return pinned
  })
  const request = { agent, userID: run.userID, objectiveID: run.record.objectiveID }
  const capture = async (patch: Uint8Array<ArrayBuffer>, overrides = {}) =>
    captureApprovedRepositorySource(env, { ...request, assignment: pin.assignment, patch, sha256: await sourceCheckpointSHA256(patch), ...overrides })
  return { run, key, turnID, request, stub, capture }
}

async function blobKey(key: string) {
  const prefix = "workspaces/" + env.CONVERSATION.idFromName(key).toString() + "/source-turn-"
  const { objects } = await env.CHECKPOINTS.list({ prefix })
  expect(objects).toHaveLength(1)
  if (!objects[0]) throw new Error("Missing capture")
  return objects[0].key
}

async function digest(key: string) {
  const hash = async (ctx: DurableObjectState) => sha256Hex(JSON.stringify([...await ctx.storage.list()]))
  return Promise.all([
    runInDurableObject(settings(), (_, ctx) => hash(ctx)),
    runInDurableObject(env.CONVERSATION.getByName(key), (_, ctx) => hash(ctx)),
  ])
}

it("binds one original uncommitted source snapshot to the claimed turn and recovers it after restart", async () => {
  const f = await fixture()
  const bytes = patchBytes()
  const [first, retry] = await Promise.all([f.capture(bytes), f.capture(bytes)])
  expect(retry).toEqual(first)
  const patchSHA = await sourceCheckpointSHA256(bytes)
  expect(first).toMatchObject({
    schemaVersion: 1, objectiveID: f.request.objectiveID, objectiveRevision: 1, turnID: f.turnID,
    repository: pilot.repository, base: pilot.expectedBaseCommit, branch: f.run.current.repository.workingBranch,
    commit: revision.commit, tree: revision.tree, patch: patchSHA, bytes: bytes.byteLength,
  })
  expect(first.workspace).toBe(await repositorySourceWorkspaceDigest(first))
  expect(first).not.toHaveProperty("blob")
  expect(await f.capture(bytes)).toEqual(first)
  expect(fetch).toHaveBeenCalledTimes(3)

  const stored = await env.CHECKPOINTS.get(await blobKey(f.key))
  if (!stored) throw new Error("Missing retained source blob")
  expect(stored.customMetadata?.encrypted).toBe("1")
  expect(new TextDecoder().decode(await stored.arrayBuffer())).not.toContain("mill")

  const before = await digest(f.key)
  await expect(runInDurableObject(f.stub(), (_, ctx) => ctx.abort())).rejects.toThrow(/abort/i)
  await expect(runInDurableObject(settings(), (_, ctx) => ctx.abort())).rejects.toThrow(/abort/i)
  const [receipt, repeat] = await Promise.all([
    readApprovedRepositorySource(env, f.request),
    readApprovedRepositorySource(env, f.request),
  ])
  expect(receipt).toEqual(repeat)
  expect(receipt.snapshot).toEqual(first)
  expect(receipt.patch).toEqual(bytes)
  expect(receipt.historical).toBe(false)
  expect(await digest(f.key)).toEqual(before)
  expect(fetch).toHaveBeenCalledTimes(3)
})

it("refuses a peer, missing snapshot and truncated partial capture", async () => {
  const f = await fixture()
  const bytes = patchBytes()
  const before = (await env.CHECKPOINTS.list({ prefix: "workspaces/" })).objects.length
  await expect(f.capture(bytes, { userID: "peer" })).rejects.toThrow(denied)
  await expect(f.capture(bytes, { assignment: "0".repeat(64) })).rejects.toThrow(denied)
  await expect(f.capture(bytes, { sha256: "0".repeat(64) })).rejects.toThrow(denied)
  await expect(readApprovedRepositorySource(env, f.request)).rejects.toThrow(denied)
  await expect(f.capture(bytes.subarray(0, bytes.byteLength - 1))).rejects.toThrow(denied)
  expect((await env.CHECKPOINTS.list({ prefix: "workspaces/" })).objects.length).toBe(before)
  expect(fetch).toHaveBeenCalledTimes(3)
})

it("retains the original snapshot and denies changed source, binding, turn or revision", async () => {
  const f = await fixture()
  const original = await f.capture(patchBytes())
  const changed = patchBytes({ commit: "d".repeat(40), tree: "e".repeat(40) }, new TextEncoder().encode('diff --git a/contract.json b/contract.json\n--- a/contract.json\n+++ b/contract.json\n@@ -1 +1 @@\n-{"unit":"cent","scale":100}\n+{"unit":"mill","scale":1000}\n\n'))
  await expect(f.capture(changed)).rejects.toThrow(denied)
  expect((await readApprovedRepositorySource(env, f.request)).snapshot).toEqual(original)

  await runInDurableObject(f.stub(), async (_, ctx) => {
    const state = await ctx.storage.get<Record<string, unknown>>("state")
    const binding = state?.workspaceRepository as Record<string, unknown>
    await ctx.storage.put("state", { ...state, workspaceRepository: { ...binding, workingBranch: "task/other" } })
  })
  await expect(readApprovedRepositorySource(env, f.request)).rejects.toThrow(denied)
})

it("denies a snapshot when its original turn is replaced or its retained patch is missing", async () => {
  const f = await fixture()
  await f.capture(patchBytes())
  await env.CHECKPOINTS.delete(await blobKey(f.key))
  await expect(readApprovedRepositorySource(env, f.request)).rejects.toThrow(denied)
  await expect(f.capture(patchBytes())).rejects.toThrow(denied)

  const second = await fixture()
  await second.capture(patchBytes())
  await runInDurableObject(second.stub(), async (_, ctx) => {
    const raw = await ctx.storage.get<Record<string, unknown>>("repository-broker:v1")
    const session = raw as { allocation: { turnID: string } }
    await ctx.storage.put("repository-broker:v1", { ...session, allocation: { ...session.allocation, turnID: "turn_other" } })
  })
  await expect(readApprovedRepositorySource(env, second.request)).rejects.toThrow(denied)
})

it("retains the original snapshot and denies capture after the approved objective revision changes", async () => {
  const f = await fixture()
  const original = await f.capture(patchBytes())
  const workOrder = { ...f.run.goal.write.workOrder, acceptanceCriteria: "A different standard" }
  const changed = await f.run.goal.store({ write: { ...f.run.goal.write, workOrder, expectedRevision: 1 } })
  expect(changed.status).toBe(200)
  await expect(f.capture(patchBytes())).rejects.toThrow(denied)
  expect(await readApprovedRepositorySource(env, f.request)).toMatchObject({ snapshot: original, historical: true })
})
