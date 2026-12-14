import { env, runInDurableObject } from "cloudflare:test"
import { afterEach, beforeAll, expect, it, vi } from "vitest"
// @ts-expect-error SQL text fixture loaded by Vite
import migration from "../migrations/0002_auth_identity.sql?raw"
import { sha256Hex } from "../src/control-auth"
import { recoverRepository } from "../src/provider-channel/repository-admission"
import { ConversationStore } from "../src/state"
import { agentSettingsName } from "../src/vault"
import { repositoryFixture } from "./helpers/repository-fixture"
import { db, prepareTenant } from "./helpers/repository-runtime"
import { applyMigration } from "./helpers/tenancy-schema"

const agent = { tenantID: "runtime", agentID: "bound" }
const settings = () => env.SETTINGS.getByName(agentSettingsName(agent))
const denied = /Repository broker unavailable/

beforeAll(async () => {
  await applyMigration(db, migration)
  await prepareTenant()
})
afterEach(() => { vi.unstubAllGlobals() })

async function admit(state: "running" | "closed" | "unresolved") {
  await runInDurableObject(settings(), (_, ctx) => ctx.storage.deleteAll())
  const setup = await repositoryFixture(agent)
  const { key, turnID } = setup.current
  await setup.admit() // Lose the response, including the turn and session IDs.
  if (state === "unresolved") {
    // Lose Work independently of the durable claim in Settings.
    await runInDurableObject(setup.stub(), (_, ctx) => ctx.storage.delete("state"))
  } else if (state === "closed") {
    await runInDurableObject(setup.stub(), (_, ctx) =>
      new ConversationStore(ctx.storage).transitionTurn(turnID, { state: "failed", finishedAt: Date.now() }))
  }
  const before = await snapshot(key)
  await expect(runInDurableObject(setup.stub(), (_, ctx) => ctx.abort())).rejects.toThrow(/abort/i)
  await expect(runInDurableObject(settings(), (_, ctx) => ctx.abort())).rejects.toThrow(/abort/i)
  return { key, turnID, before, request: { agent, userID: setup.owner.userID, objectiveID: setup.goal.record.objectiveID } }
}

// Settings must supply the Work key. The new host has no previous
// conversation, branch grant, review receipt or runtime session.
function coldHost(afterState?: () => Promise<unknown>) {
  const storageFor = vi.fn((key: string) => ({
    get: async <T>(name: string) => {
      const value = await runInDurableObject(env.CONVERSATION.getByName(key), (_, ctx) => ctx.storage.get<T>(name))
      if (name === "state") await afterState?.()
      return value
    },
  }))
  return { env: { ...env, TENANCY: db, BRANCH_MCP_GRANTS: undefined }, storageFor }
}

async function snapshot(key: string) {
  const digest = async (ctx: DurableObjectState) => sha256Hex(JSON.stringify([...await ctx.storage.list()]))
  return Promise.all([
    runInDurableObject(settings(), (_, ctx) => digest(ctx)),
    runInDurableObject(env.CONVERSATION.getByName(key), (_, ctx) => digest(ctx)),
  ])
}

it.each(["running", "closed", "unresolved"] as const)("reads the original coding attempt after both stores restart (%s)", async state => {
  const { key, turnID, request, before } = await admit(state)
  const host = coldHost()
  const read = () => recoverRepository(host, request)
  const expected = { turnID, state }
  expect(await Promise.all([read(), read()])).toStrictEqual([expected, expected])
  expect(host.storageFor.mock.calls).toEqual([[key], [key]])
  expect(await snapshot(key)).toEqual(before)
  expect(fetch).not.toHaveBeenCalled()
})

function verified(userID: string, value: boolean) {
  return db.prepare('UPDATE "user" SET email_verified=? WHERE id=?').bind(Number(value), userID).run()
}

it("refuses a different caller, missing objective and revoked owner without starting work", async () => {
  const { key, request, before } = await admit("running")
  const host = coldHost()
  await expect(recoverRepository(host, { ...request, userID: "peer" })).rejects.toThrow(denied)
  await expect(recoverRepository(host, { ...request, objectiveID: crypto.randomUUID() })).rejects.toThrow(denied)
  await verified(request.userID, false)
  try {
    await expect(recoverRepository(host, request)).rejects.toThrow(denied)
  } finally {
    await verified(request.userID, true)
  }
  expect(host.storageFor).not.toHaveBeenCalled()
  expect(await snapshot(key)).toEqual(before)
  expect(fetch).not.toHaveBeenCalled()
})

it("withholds a running turn when access is revoked during the read", async () => {
  const { key, request, before } = await admit("running")
  const revoke = vi.fn(() => verified(request.userID, false))
  const host = coldHost(revoke)
  try {
    await expect(recoverRepository(host, request)).rejects.toThrow(denied)
    expect(revoke).toHaveBeenCalledOnce()
  } finally {
    await verified(request.userID, true)
  }
  expect(await snapshot(key)).toEqual(before)
  expect(fetch).not.toHaveBeenCalled()
})
