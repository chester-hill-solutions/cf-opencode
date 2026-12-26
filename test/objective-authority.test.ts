import { env, runInDurableObject } from "cloudflare:test"
import { beforeAll, beforeEach, expect, it, vi } from "vitest"
// @ts-expect-error SQL file loaded as raw text by Vite.
import authMigration from "../migrations/0002_auth_identity.sql?raw"
import { applyMigration } from "./helpers/tenancy-schema"
import { sha256Hex } from "../src/control-auth"
import type { ObjectiveIntent } from "../src/objective-authority"
import { checkObjectiveAuthority as check, type ObjectiveSnapshot } from "../src/objective-authority-check"
import { agentSettingsName } from "../src/vault"
import { ownerIdentity } from "../src/workspace-owner-identity"

const db = env.TENANCY as D1Database
const actor = { tenantID: "pilot", agentID: "builder" }
const settings = env.SETTINGS.getByName(agentSettingsName(actor))
const resource = {
  runID: "829aee5e-50fe-44f0-83c1-03d643850a9e", repository: "https://github.com/example/objective-pilot",
  baseBranch: "main", expectedBaseCommit: "a".repeat(40), slots: ["contract"],
}
const intent: ObjectiveIntent = {
  objectiveID: "pilot", grantID: "child", taskID: "contract", operation: "recover",
  slot: "contract", audience: "objective", digest: "f".repeat(64),
}

beforeAll(async () => {
  await applyMigration(db, authMigration)
  await db.prepare('INSERT INTO "user" (id,name,email,email_verified) VALUES (?, ?, ?, 1)').bind("owner", "Owner", "owner@example.test").run()
  await db.prepare("INSERT INTO tenants (id,name,created_at,owner_user_id) VALUES ('pilot','Pilot',1,'owner')").run()
  await db.prepare("INSERT INTO agents (id,tenant_id,name,created_at) VALUES ('builder','pilot','Builder',1)").run()
})

beforeEach(async () => {
  await runInDurableObject(settings, (_object, state) => state.storage.deleteAll())
  await db.prepare("UPDATE agents SET created_at=1 WHERE id='builder'").run()
  await db.prepare('UPDATE "user" SET email_verified=1 WHERE id=?').bind("owner").run()
})

async function fixture() {
  const token = crypto.randomUUID()
  const expiresAt = Date.now() + 60_000
  const [owner, tokenSHA256] = await Promise.all([ownerIdentity(env, actor), sha256Hex(token)])
  if (!owner) throw new Error("Expected verified owner")
  const bearer = { ...resource, ...actor, expiresAt: new Date(expiresAt).toISOString(), tokenSHA256 }
  const runtime = {
    TENANCY: db, TENANCY_MODE: "strict", WORKSPACE_PINNED_STARTS: "true", SETTINGS: env.SETTINGS,
    BRANCH_MCP_GRANTS: JSON.stringify([bearer]),
  }
  const common = {
    actor, subjectID: owner.hash, expiresAt, policyRevision: "v1", revoked: false,
    objectiveID: intent.objectiveID, audience: intent.audience, budgetUSD: 1,
  }
  const snapshot: ObjectiveSnapshot = {
    policyRevision: "v1",
    parent: { ...resource, ...common, id: "parent", operations: ["dispatch", "recover"] },
    grant: { ...common, id: "child", operations: ["recover", "dispatch"], slot: intent.slot, taskID: intent.taskID,
      digest: intent.digest, parentID: "parent" },
    budget: { spentUSD: 0, reservedUSD: 0, requestedUSD: 0 },
  }
  const load = vi.fn(async () => snapshot)
  const request = new Request("https://fixture.invalid/mcp/branches", { headers: { authorization: "Bearer " + token } })
  return { request, runtime, bearer, snapshot, load, token }
}

it("S7 re-resolves the exact scoped bearer, owner and current grant for each recovery", async () => {
  const a = await fixture()
  const first = await check(a.request, a.runtime, intent, a.load)
  expect(first.decision).toBe("allow")
  expect(a.load).toHaveBeenCalledWith({ actor, subjectID: a.snapshot.parent.subjectID, intent })
  expect(JSON.stringify(first)).not.toContain(a.token)
  const b = await fixture()
  expect((await check(a.request, b.runtime, intent, a.load)).reason).toBe("branch_denied")
  expect(await check(b.request, b.runtime, intent, a.load)).toEqual(first)
  a.snapshot.parent.revoked = true
  expect((await check(b.request, b.runtime, intent, a.load)).reason).toBe("parent_revoked")
  expect(a.load).toHaveBeenCalledTimes(3)
})

it("rejects broad credentials, disabled starts, another slot or a changed pin", async () => {
  const { request, runtime, bearer, load, token } = await fixture()
  for (const change of [{ API_TOKEN: token }, { MCP_TOKEN: token }, { WORKSPACE_PINNED_STARTS: "false" }]) {
    expect((await check(request, { ...runtime, ...change }, intent, load)).reason).toBe("branch_denied")
  }
  expect((await check(request, runtime, { ...intent, slot: "consumer" }, load)).reason).toBe("slot_denied")
  expect(load).not.toHaveBeenCalled()
  runtime.BRANCH_MCP_GRANTS = JSON.stringify([{ ...bearer, expectedBaseCommit: "e".repeat(40) }])
  expect((await check(request, runtime, intent, load)).reason).toBe("resource_mismatch")
})

it("S4 authority unavailable never reuses a prior decision or discloses errors", async () => {
  const { request, runtime, load, token } = await fixture()
  expect((await check(request, runtime, intent, load)).decision).toBe("allow")
  const closed = { decision: "deny", reason: "authority_unavailable", fingerprint: null, policyRevision: null }
  expect(await check(request, runtime, intent, async () => { throw new Error(token) })).toEqual(closed)
  expect(await check(request, runtime, intent, async () => undefined)).toEqual(closed)
  expect(await check(request, { ...runtime, TENANCY_MODE: "legacy" }, intent, load)).toEqual(closed)
})

it("S8 owner verification and agent incarnation must both survive recovery", async () => {
  const { request, runtime, load } = await fixture()
  expect((await check(request, runtime, intent, load)).decision).toBe("allow")
  await db.prepare("UPDATE agents SET created_at=2 WHERE id='builder'").run()
  expect((await check(request, runtime, intent, load)).reason).toBe("subject_mismatch")
  await db.prepare('UPDATE "user" SET email_verified=0 WHERE id=?').bind("owner").run()
  expect((await check(request, runtime, intent, load)).reason).toBe("subject_mismatch")
  expect(load).toHaveBeenCalledTimes(2)
})

it("S9 checks existing holds without creating any, even after a daily cap change", async () => {
  const { request, runtime, load, snapshot } = await fixture()
  const post = (path: string, data: object) => settings.fetch("https://settings" + path, { method: "POST", body: JSON.stringify(data) })
  const dispatch = { ...intent, operation: "dispatch" as const }
  snapshot.budget.requestedUSD = 0.1
  expect((await post("/put", { dailyBudgetUSD: 0.2 })).ok).toBe(true)
  expect((await post("/usage/reserve", { conversationID: "sibling", reservationID: "r1", costUSD: 0.1 })).ok).toBe(true)
  expect((await check(request, runtime, dispatch, load)).decision).toBe("allow")
  expect((await post("/put", { dailyBudgetUSD: 0.1 })).ok).toBe(true)
  expect((await check(request, runtime, dispatch, load)).reason).toBe("budget_exhausted")
  expect((await post("/put", { dailyBudgetUSD: 0 })).ok).toBe(true)
  expect((await check(request, runtime, dispatch, load)).decision).toBe("allow")
  snapshot.grant.budgetUSD = 0
  expect((await check(request, runtime, dispatch, load)).reason).toBe("budget_exhausted")
  expect(await (await settings.fetch("https://settings/usage/today")).json()).toMatchObject({ admittedUSD: 0.1 })
})

it("S9 unresolved daily usage blocks spend while scoped recovery stays available", async () => {
  const { request, runtime, load, snapshot } = await fixture()
  const date = new Date().toISOString().slice(0, 10)
  await runInDurableObject(settings, (_object, state) => state.storage.put("usage:" + date + ":legacy", { legacyOpening: {} }))
  snapshot.budget.requestedUSD = 0.1
  expect(await check(request, runtime, { ...intent, operation: "dispatch" }, load)).toMatchObject({
    decision: "deny", reason: "budget_unavailable", policyRevision: "v1",
  })
  snapshot.budget.requestedUSD = 0
  expect((await check(request, runtime, intent, load)).decision).toBe("allow")
})

it("keeps an existing owner denial when the daily budget is unavailable", async () => {
  const { request, runtime, load, snapshot } = await fixture()
  snapshot.parent.revoked = true
  snapshot.budget.requestedUSD = 0.1
  const getByName = vi.fn(() => { throw new Error("Settings unavailable") })
  const unavailable = { ...runtime, SETTINGS: { getByName } as unknown as typeof runtime.SETTINGS }
  const result = await check(request, unavailable, intent, load)
  expect(result).toMatchObject({ decision: "deny", reason: "parent_revoked", policyRevision: "v1" })
  expect(getByName).toHaveBeenCalledTimes(1)
  snapshot.budget.requestedUSD = 0
  snapshot.parent.revoked = false
  expect((await check(request, unavailable, intent, load)).decision).toBe("allow")
  expect(getByName).toHaveBeenCalledTimes(1)
})
