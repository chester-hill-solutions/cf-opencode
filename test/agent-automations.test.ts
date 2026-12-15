import { beforeAll, beforeEach, describe, expect, it } from "vitest"
import { env, runInDurableObject, SELF } from "cloudflare:test"
import { agentAutomations, type AgentAutomations } from "../src/agent-automations"
import { AUTOMATION_PAGE_SIZE, pruneRecentConversations } from "../src/automation-index"
import { conversationKey } from "../src/tenancy"
import { issueTestTenantKey, tenantKeyScope } from "./helpers/tenant-api-key"
import type { AutomationStatus } from "../src/workspace-automation"

const origin = "https://harness.test"
const agent = { tenantID: "one", agentID: "agent-one" }
let source: string
const sibling = conversationKey({ ...agent, agentID: "agent-one-sibling" }, "work-a")
const settings = env.SETTINGS.getByName("global")
const stored = (key = source) => env.CONVERSATION.getByName(key)
const headers = { authorization: "Bearer test-token", "content-type": "application/json" }
const request = (method: string, body?: object, key = source, suffix = "") =>
  SELF.fetch(origin + "/api/conversations/" + encodeURIComponent(key) + "/workspace/automation" + suffix,
    { headers, method, body: JSON.stringify(body) })
const read = (cursor = "") => agentAutomations(env, new URL(origin + "/api/agent/automations" + cursor), agent)
const page = async (cursor = "") => (await read(cursor)).json<AgentAutomations>()

async function create(key = source, enabled = false) {
  const { scope } = await (await request("GET", undefined, key)).json<AutomationStatus>()
  const input = { expectedRevision: null, expectedRuleID: null, expectedProfileID: scope?.profileID,
    expectedBindingID: null, task: "Report status", localTime: "10:00", timeZone: "UTC", enabled }
  const saved = await request("PUT", input, key)
  expect(saved.status).toBe(200)
  const { rule } = await saved.json<AutomationStatus>()
  return { input, fence: { expectedRevision: rule?.revision, expectedRuleID: rule?.ruleID } }
}

beforeAll(async () => {
  const token = await issueTestTenantKey(env, tenantKeyScope("one"), undefined, "agent automation fixture")
  headers.authorization = "Bearer " + token
})

beforeEach(async () => {
  source = conversationKey(agent, "work-" + crypto.randomUUID())
  await runInDurableObject(settings, async (_instance, state) => state.storage.deleteAll())
})

describe("agent automation management", () => {
  it("keeps paused and enabled rules after Work listing expiry, scoped by exact agent", async () => {
    const { input, fence } = await create()
    await create(sibling)
    await runInDurableObject(settings, async (_instance, state) => {
      await state.storage.delete(["conversation:" + source, "conversation:" + sibling])
    })
    const index = await page()
    expect(index).toMatchObject({ items: [{ conversation: source, status: { rule: { enabled: false },
      nextRun: null, runs: [] } }], unavailable: [], nextCursor: null })
    expect((await read("?cursor=" + encodeURIComponent(sibling))).status).toBe(400)
    expect((await read("?cursor=x&cursor=y")).status).toBe(400)
    expect((await request("PUT", { ...input, ...fence, enabled: true })).status).toBe(200)
    const next = await page()
    expect(next.items[0]?.status.nextRun?.dueAt).toBeGreaterThan(Date.now())
    expect(next.items[0]?.status.runs).toEqual([])
  })

  it("migrates an older schedule before pruning and paginates even across unscheduled Work", async () => {
    await create()
    await runInDurableObject(settings, async (_instance, state) => {
      // Simulate an installation whose saves only registered recent conversations.
      await state.storage.deleteAll()
      const legacy = [...Array.from({ length: AUTOMATION_PAGE_SIZE }, (_, i) => conversationKey(agent, "before-" + i)), source]
      await state.storage.put(Object.fromEntries(legacy.map(key => ["conversation:" + key, { key, lastSeenAt: 1 }])))
      expect(await pruneRecentConversations(state.storage, 2)).toBe(legacy.length)
      expect(await pruneRecentConversations(state.storage, 2)).toBe(0)
    })
    const first = await page()
    expect(first.items).toEqual([])
    expect(first.nextCursor).toBeTruthy()
    const second = await page("?cursor=" + encodeURIComponent(first.nextCursor ?? ""))
    expect(second.items.map(row => row.conversation)).toEqual([source])
    expect(second.nextCursor).toBeNull()
    // Verified empty provisional rows disappear without losing paused schedules.
    expect((await page()).items.map(row => row.conversation)).toEqual([source])
  })

  it("recovers an already pruned, paused schedule when opened by its exact Work key", async () => {
    const { scope } = await (await request("GET")).json<AutomationStatus>()
    const rule = { schemaVersion: 1, ruleID: crypto.randomUUID(), revision: 1, enabled: false,
      task: "Legacy", effectiveAt: 1, localTime: "10:00", timeZone: "UTC", missedRunPolicy: "skip" }
    await runInDurableObject(stored(), async (_instance, state) => {
      await state.storage.put("conversationAutomation", { rule, scope, runs: [] })
    })
    expect((await page()).items).toEqual([])
    expect(await (await request("GET")).json()).toMatchObject({ rule })
    expect(await page()).toMatchObject({ items: [{ conversation: source, status: { rule, runs: [] } }] })
  })

  it("reports a failed schedule read separately from an empty list", async () => {
    await create()
    await runInDurableObject(stored(), async (_instance, state) => {
      await state.storage.put("conversationAutomation", { rule: { enabled: true } })
    })
    expect(await page()).toMatchObject({ items: [], unavailable: [source] })
  })

  it("requires the exact rule for removal and fences edits and runs across delete and recreate", async () => {
    const { input, fence } = await create(source, true)
    expect((await request("DELETE", {})).status).toBe(400)
    expect((await request("DELETE", { ...fence, expectedRevision: 2 })).status).toBe(409)
    expect(await (await request("DELETE", fence)).json()).toEqual({ ok: true })
    expect((await page()).items).toEqual([])
    expect(await (await request("GET")).json()).toMatchObject({ rule: null, runs: [] })
    const replacement = await create()
    expect(replacement.fence.expectedRuleID).not.toBe(fence.expectedRuleID)
    expect((await request("DELETE", fence)).status).toBe(409)
    expect((await request("PUT", { ...input, ...fence })).status).toBe(409)
    expect((await request("POST", { requestID: crypto.randomUUID(), ...fence }, source, "/run")).status).toBe(409)
    expect((await request("PUT", { ...input, expectedRevision: 1, expectedRuleID: undefined })).status).toBe(409)
    expect((await request("POST", { requestID: crypto.randomUUID() }, source, "/run")).status).toBe(409)
    expect((await page()).items[0]?.status.runs).toEqual([])
  })

  it("keeps the current rule and receipt while a manual run is in flight", async () => {
    const { fence } = await create()
    const body = { requestID: crypto.randomUUID(), ...fence }
    const submit = () => request("POST", body, source, "/run")
    const receipt = await (await submit()).json()
    expect(receipt).toMatchObject({ run: { status: "queued" } })
    expect(await (await submit()).json()).toEqual(receipt)
    expect((await request("DELETE", fence)).status).toBe(409)
    const index = await page()
    expect(index.items[0]?.status.runs).toHaveLength(1)
    expect(index.items[0]?.status.runs[0]).not.toHaveProperty("requestID")
  })
})
