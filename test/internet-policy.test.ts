import { env, SELF } from "cloudflare:test"
import { expect, it } from "vitest"
import type { AgentPreferences } from "../src/agent-preferences"
import { agentSettingsName } from "../src/vault"
import { internetPolicy } from "../src/internet-policy"
import type { HarnessSettings } from "../src/settings"

const on = { mode: "on", hosts: [] }
const off = { mode: "off", hosts: [] }
const filtered = { mode: "filtered", hosts: ["api\\.example\\.com"] }

async function agent() {
  const tenantID = "internet-" + crypto.randomUUID()
  const agentID = crypto.randomUUID()
  const stub = env.SETTINGS.getByName(agentSettingsName({ tenantID, agentID }))
  const read = async () => (await stub.fetch("https://settings/preferences")).json<AgentPreferences>()
  const update = async (internet: unknown, expectedVersion: number, extra = {}) => {
    const { workspaceRepo, workspaceBranch, model, streaming, pollSeconds } = await read()
    return stub.fetch("https://settings/preferences", { method: "PUT", body: JSON.stringify({
      workspaceRepo, workspaceBranch, model, streaming, pollSeconds, internet, expectedVersion, ...extra,
    }) })
  }
  const admin = (path: string, method: string, body?: object, token = "test-token") => SELF.fetch("https://harness.test/api/" + path, {
    method, headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify(body),
  })
  expect((await admin("tenants", "POST", { id: tenantID, slackTeamID: "T" + agentID.replaceAll("-", ""), name: "Internet" })).ok).toBe(true)
  expect((await admin("agents", "POST", { id: agentID, tenantID, name: "Agent" })).ok).toBe(true)
  const path = "tenants/" + tenantID + "/agents/" + agentID
  return { admin, stub, read, update, path }
}

it("persists a scoped restriction, rejects stale and invalid writes and never relaxes an operator ceiling", async () => {
  const { admin, stub, read, update, path } = await agent()
  const sibling = await agent()
  const before = await read()
  expect(before).toMatchObject({ internet: on, internetBounds: on })
  expect((await update({ mode: "filtered", hosts: [] }, before.version)).status).toBe(400)
  expect((await update(off, before.version, { internetBounds: on })).status).toBe(400)
  expect((await update(off, before.version)).status).toBe(200)
  expect((await update(on, before.version)).status).toBe(409)
  const offline = await read()
  expect(offline.internet).toEqual(off)
  expect((await sibling.read()).internet).toEqual(on)
  const operator = { internetBounds: filtered, expectedVersion: offline.version }
  expect((await admin(path + "/internet", "PUT", operator, "mcp-token")).status).toBe(401)
  expect((await admin(path + "/internet", "PUT", operator)).status).toBe(200)
  expect((await admin(path + "/internet", "PUT", operator)).status).toBe(409)
  expect((await admin(path + "/budget", "PUT", { dailyBudgetUSD: 2 })).status).toBe(200)
  const constrained = await read()
  expect(constrained).toMatchObject({ internet: off, internetBounds: filtered })
  expect((await update(on, constrained.version)).status).toBe(200)
  expect(internetPolicy(await (await stub.fetch("https://settings/get")).json<HarnessSettings>())).toEqual([filtered])
})
