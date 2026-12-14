import { env, runInDurableObject } from "cloudflare:test"
import { afterEach, beforeAll, expect, it, vi } from "vitest"
// @ts-expect-error SQL text fixture loaded by Vite
import migration from "../migrations/0002_auth_identity.sql?raw"
import { sha256Hex } from "../src/control-auth"
import { objectiveDecisionPacket } from "../src/objective-acceptance"
import type { ObjectiveRecord, ObjectiveWrite } from "../src/objective-record"
import { admitRepository, reviewRepository } from "../src/provider-channel/repository-admission"
import type { RepositoryHost } from "../src/provider-channel/repository-broker-authority"
import { brokerState, readSession } from "../src/provider-channel/repository-broker-calls"
import type { HarnessSettings } from "../src/settings"
import { ConversationStore, type ConversationState } from "../src/state"
import { agentSettingsName } from "../src/vault"
import { repositoryFixture } from "./helpers/repository-fixture"
import { db, prepareTenant } from "./helpers/repository-runtime"
import { applyMigration } from "./helpers/tenancy-schema"

const actor = { tenantID: "runtime", agentID: "bound" }
const settings = () => env.SETTINGS.getByName(agentSettingsName(actor))
const denied = /Repository broker unavailable/
type Fixture = Awaited<ReturnType<typeof repositoryFixture>>
type Pin = Awaited<ReturnType<typeof reviewRepository>>

beforeAll(async () => {
  await applyMigration(db, migration)
  await prepareTenant()
})
afterEach(() => { vi.unstubAllGlobals() })

async function fixture() {
  await runInDurableObject(settings(), (_, ctx) => ctx.storage.deleteAll())
  return repositoryFixture(actor)
}

async function ledger(reservedUSD = 0) {
  const response = await settings().fetch("https://settings/usage/today")
  expect(await response.json()).toMatchObject({ costUSD: 0, reservedUSD })
  expect(fetch).not.toHaveBeenCalled()
}

async function noWork({ host, container }: Fixture, reservedUSD = 0) {
  const state = await host.storage.get<ConversationState>("state")
  expect(state?.turns ?? []).toEqual([])
  expect(state?.queue ?? []).toEqual([])
  expect(state?.budgetReservation).toBeUndefined()
  expect(await host.storage.get(brokerState)).toBeUndefined()
  expect(container.interceptOutboundHttp).not.toHaveBeenCalled()
  await ledger(reservedUSD)
}

async function revise({ current, goal }: Fixture, changes: Partial<ObjectiveWrite>) {
  const response = await goal.store({ write: { ...goal.write, expectedRevision: 1, ...changes } })
  expect(response.status).toBe(200)
  const { record } = await response.json<{ record: ObjectiveRecord }>()
  expect(record.current.revision).toBe(2)
  const packet = await objectiveDecisionPacket(record)
  const digest = await sha256Hex(JSON.stringify([packet.inputSHA256, packet.criteriaSHA256]))
  current.intent.digest = current.snapshot.grant.digest = digest
  return record
}

// Race the actual text admission transaction. It owns both the response link
// and its hold. No public handler or inference is needed to test exclusion.
async function textClaim({ goal, owner }: Fixture, record = goal.record) {
  const { version, onboarding } = await (await settings().fetch("https://settings/get")).json<HarnessSettings>()
  const { objectiveRevision, inputSHA256, criteriaSHA256 } = await objectiveDecisionPacket(record)
  const pin = { turnID: "turn_" + crypto.randomUUID(), ownerHash: owner.hash, inputSHA256, criteriaSHA256,
    objectiveRevision, settingsVersion: version, providerRevision: onboarding.providerRevision }
  const dispatch = { schemaVersion: 1, expectedRevision: objectiveRevision, profile: "one-response-v1" }
  return () => goal.store({ action: { dispatch, pin } })
}

async function restart(f: Fixture) {
  await expect(runInDurableObject(f.stub(), (_, ctx) => ctx.abort())).rejects.toThrow(/abort/i)
  await expect(runInDurableObject(settings(), (_, ctx) => ctx.abort())).rejects.toThrow(/abort/i)
}

async function oneTurn({ stub, current, review, goal }: Fixture) {
  await runInDurableObject(stub(), async (_, { storage }) => {
    const store = new ConversationStore(storage)
    const state = await store.get()
    expect(state.turns).toHaveLength(1)
    const turn = await store.getTurn(current.turnID)
    if (!turn) throw new Error("Missing admitted Work turn")
    expect(turn).toMatchObject({ state: "running", sessionID: review.sessionID })
    expect(await store.turnWorkOrder(turn)).toEqual(goal.record.current.workOrder)
    expect(state.turnID).toBe(current.turnID)
  })
  await ledger()
}

it("binds a single exact reviewed revision across simultaneous admissions and cold recovery", async () => {
  const f = await fixture()
  const { host, current, review } = f
  const pin = await reviewRepository(host, review)
  expect(await reviewRepository(host, review)).toEqual(pin)
  await expect(reviewRepository(host, { ...review, sessionID: "ses_other" })).rejects.toThrow(denied)
  await noWork(f)
  const send = () => admitRepository(host, pin)
  const attempts = await Promise.all([send(), send()])
  expect(attempts.filter(item => item.created)).toHaveLength(1)
  const expected = { turnID: current.turnID, sessionID: review.sessionID }
  for (const item of attempts) expect(item).toMatchObject(expected)
  await oneTurn(f)
  await restart(f)
  expect(await send()).toMatchObject({ ...expected, created: false })
  await oneTurn(f)
  expect((await (await textClaim(f))()).status).toBe(409)
  const updated = await revise(f, { spendCeilingUSD: 0.95 })
  current.snapshot.grant.budgetUSD = 0.95
  await expect(reviewRepository(host, { ...review, expectedRevision: 2 })).rejects.toThrow(denied)
  expect((await (await textClaim(f, updated))()).status).toBe(409)
  await oneTurn(f)
})

it("lets exactly one of text and coding claim the same objective", async () => {
  const f = await fixture()
  const approval = await reviewRepository(f.host, f.review)
  const text = await textClaim(f)
  const [coding, response] = await Promise.all([
    admitRepository(f.host, approval).catch(() => null), text(),
  ])
  if (coding) {
    expect(coding.created).toBe(true)
    expect(response.status).toBe(409)
    await oneTurn(f)
  } else {
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ created: true })
    await expect(admitRepository(f.host, approval)).rejects.toThrow(denied)
    await noWork(f, 0.266)
  }
})

it("does not reopen a text attempt on a newer revision", async () => {
  const f = await fixture()
  const send = await textClaim(f)
  expect(await (await send()).json()).toMatchObject({ created: true })
  await revise(f, { spendCeilingUSD: 0.9 })
  f.current.snapshot.grant.budgetUSD = 0.9
  await expect(reviewRepository(f.host, { ...f.review, expectedRevision: 2 })).rejects.toThrow(denied)
  await noWork(f, 0.266)
})

it("preserves a consumed attempt after interruption between Settings claim and Work creation", async () => {
  const f = await fixture()
  const { host } = f
  const pin = await reviewRepository(host, f.review)
  let writes = 0
  const interrupted: RepositoryHost = { ...host, storage: { ...host.storage,
    transaction: async fn => {
      if (++writes === 2) throw new Error("Interrupted Work commit")
      return host.storage.transaction(fn)
    },
  } }
  await expect(admitRepository(interrupted, pin)).rejects.toThrow()
  expect(writes).toBe(2)
  await restart(f)
  expect(await admitRepository(host, pin)).toMatchObject({ created: false, turnID: pin.turnID })
  expect((await (await textClaim(f))()).status).toBe(409)
  await noWork(f)
})

it("refuses altered review receipts without consuming the genuine authorization", async () => {
  const f = await fixture()
  const pin = await reviewRepository(f.host, f.review)
  const other = "f".repeat(64)
  const changes: Partial<Pin>[] = [
    { approvalID: crypto.randomUUID() }, { ownerHash: other }, { sessionID: "ses_other" },
    { turnID: "turn_other" }, { objectiveID: crypto.randomUUID() }, { objectiveRevision: 2 },
    { inputSHA256: other }, { criteriaSHA256: other }, { orderDigest: other.slice(0, 32) }, { digest: other },
    { approvalID: "malformed" }, { orderDigest: other }, { sessionID: "" },
    { settingsVersion: pin.settingsVersion + 1 }, { providerRevision: pin.providerRevision + 1 },
    { key: f.current.key + "-other" }, { fingerprint: other }, { budgetUSD: 3 },
  ]
  for (const changed of changes) await expect(admitRepository(f.host, { ...pin, ...changed })).rejects.toThrow(denied)
  await noWork(f)
  expect((await admitRepository(f.host, pin)).created).toBe(true)
  await oneTurn(f)
})

it("refuses a substituted creator, stale review revision or nonmatching assignment", async () => {
  const f = await fixture()
  const { host, review, current } = f
  await expect(reviewRepository(host, { ...review, userID: "peer" })).rejects.toThrow(denied)
  await expect(reviewRepository(host, { ...review, expectedRevision: 2 })).rejects.toThrow(denied)
  current.intent.digest = current.snapshot.grant.digest = "a".repeat(64)
  await expect(reviewRepository(host, review)).rejects.toThrow(denied)
  await noWork(f)
})

const changes: Record<string, (f: Fixture) => void> = {
  "revoked grant": f => { f.current.snapshot.grant.revoked = true },
  "changed grant": f => { f.current.snapshot.grant.id = f.current.intent.grantID = "other" },
  "replacement checkout": f => { f.current.repository.bindingID = crypto.randomUUID() },
  "new turn": f => { f.current.turnID = "turn_other" },
  "out-of-scope agent": f => { f.current.snapshot.grant.actor.agentID = "other" },
  "out-of-scope workspace": f => { f.current.snapshot.parent.actor.tenantID = "other" },
  "expired grant": f => { f.current.snapshot.grant.expiresAt = Date.now() - 1 },
  "exhausted allocation": f => { f.current.snapshot.budget.spentUSD = 0.203 },
}
it.each(Object.entries(changes))("fails closed before Work creation on %s", async (_, change) => {
  const f = await fixture()
  const approval = await reviewRepository(f.host, f.review)
  change(f)
  await expect(admitRepository(f.host, approval)).rejects.toThrow(denied)
  await noWork(f)
})

it.each([0, 0.797])("refuses an unenforceable daily ceiling of %s before Work", async dailyBudgetUSD => {
  const f = await fixture()
  const saved = await settings().fetch("https://settings/put", { method: "POST", body: JSON.stringify({ dailyBudgetUSD }) })
  expect(saved.status).toBe(200)
  await expect(f.admit()).rejects.toThrow(denied)
  await noWork(f)
})

it("checks remaining headroom after review, including another reservation", async () => {
  const f = await fixture()
  const pin = await reviewRepository(f.host, f.review)
  const sibling = { conversationID: "different", reservationID: "other", costUSD: 0.25 }
  const response = await settings().fetch("https://settings/usage/reserve", { method: "POST", body: JSON.stringify(sibling) })
  expect(response.ok).toBe(true)
  await expect(admitRepository(f.host, pin)).rejects.toThrow(denied)
  await noWork(f, sibling.costUSD)
})

it.each([{ spendCeilingUSD: 0.797999 }, { unresolvedDecisions: ["Pending approval"] }])(
  "rejects superseded approval and ineligible new revision %j", async change => {
    const f = await fixture()
    const pin = await reviewRepository(f.host, f.review)
    await revise(f, change)
    await expect(admitRepository(f.host, pin)).rejects.toThrow(denied)
    await expect(reviewRepository(f.host, { ...f.review, expectedRevision: 2 })).rejects.toThrow(denied)
    await noWork(f)
  })

it("rechecks the saved revision at the final send after acquiring the hold", async () => {
  const f = await fixture()
  const { confirm, call } = await f.start()
  await confirm()
  const current = f.host.current
  let changed = false
  f.host.current = async () => {
    if (!changed && (await readSession(f.host)).calls[0]?.hold) {
      changed = true
      const workOrder = { ...f.goal.write.workOrder, acceptanceCriteria: "Changed criterion" }
      const response = await f.goal.store({ write: { ...f.goal.write, expectedRevision: 1, workOrder } })
      expect(response.status).toBe(200)
    }
    return current()
  }
  expect((await call()).status).toBe(502)
  expect(changed).toBe(true)
  expect((await call("retry")).status).toBe(403)
  await ledger()
})

it("returns the original when a competing claim writes Work before this checkout check", async () => {
  const f = await fixture()
  const { host } = f
  const approval = await reviewRepository(host, f.review)
  let created = false
  const delayed: RepositoryHost = { ...host, storage: { ...host.storage,
    transaction: async fn => {
      if (!created) created = (await admitRepository(host, approval)).created
      return host.storage.transaction(fn)
    },
  } }
  expect(await admitRepository(delayed, approval)).toMatchObject({ created: false, turnID: approval.turnID })
  expect(created).toBe(true)
  await oneTurn(f)
})

it("requires explicit replacement after changed settings and permanently fences the old approval", async () => {
  const f = await fixture()
  const { host, review } = f
  const first = await reviewRepository(host, review)
  const update = await settings().fetch("https://settings/put", { method: "POST", body: JSON.stringify({ dailyBudgetUSD: 0.9 }) })
  expect(update.status).toBe(200)
  await expect(admitRepository(host, first)).rejects.toThrow(denied)
  await expect(reviewRepository(host, review)).rejects.toThrow(denied)
  await expect(reviewRepository(host, { ...review, replacesApprovalID: crypto.randomUUID() })).rejects.toThrow(denied)
  const replacement = await reviewRepository(host, { ...review, replacesApprovalID: first.approvalID })
  expect(replacement.approvalID).not.toBe(first.approvalID)
  await expect(admitRepository(host, first)).rejects.toThrow(denied)
  await noWork(f)
  expect((await admitRepository(host, replacement)).created).toBe(true)
  await expect(reviewRepository(host, { ...review, replacesApprovalID: replacement.approvalID })).rejects.toThrow(denied)
  await oneTurn(f)
})

it("rejects a branch grant without the owner's saved objective", async () => {
  const f = await fixture()
  await runInDurableObject(settings(), async (_, { storage }) => {
    const keys = [...(await storage.list({ prefix: "objective-record:" })).keys()]
    expect(keys).toHaveLength(2)
    await storage.delete(keys)
  })
  expect((await f.goal.store()).status).toBe(404)
  await expect(f.admit()).rejects.toThrow(denied)
  await noWork(f)
})

it("denies a changed owner identity even when the same user still owns the workspace", async () => {
  const f = await fixture()
  const pin = await reviewRepository(f.host, f.review)
  await db.prepare("UPDATE tenants SET created_at=2 WHERE id=?").bind(actor.tenantID).run()
  try {
    await expect(admitRepository(f.host, pin)).rejects.toThrow(denied)
    await noWork(f)
  } finally {
    await db.prepare("UPDATE tenants SET created_at=1 WHERE id=?").bind(actor.tenantID).run()
  }
})

it("admits exactly the saved three-call ceiling when existing reservations leave that much headroom", async () => {
  const f = await fixture()
  const record = await revise(f, { spendCeilingUSD: 0.798 })
  f.current.snapshot.grant.budgetUSD = record.current.spendCeilingUSD
  const sibling = { reservationID: "other", conversationID: "different", costUSD: 0.202 }
  const reserved = await settings().fetch("https://settings/usage/reserve", { method: "POST", body: JSON.stringify(sibling) })
  expect(reserved.status).toBe(200)
  const pin = await reviewRepository(f.host, { ...f.review, expectedRevision: 2 })
  expect((await admitRepository(f.host, pin)).created).toBe(true)
  await ledger(sibling.costUSD)
})
