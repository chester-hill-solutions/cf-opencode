import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openStandaloneConversationStorage, provisionStandaloneConversationStorage, type StandaloneConversationStorage } from "../scripts/standalone-conversation-storage"
import { fenceSettingsRequest, formatLedgerFence, parseLedgerFence, standaloneSettingsHandle, STANDALONE_SETTINGS_FENCE_HEADER } from "../scripts/standalone-settings-authority"
import { openStandaloneSessionAdmission, type StandaloneSessionAdmission } from "../scripts/standalone-session-admission"
import type { SettingsHandle } from "../src/vault"
import { channelChargeBoundUSD, channelHoldPricing } from "../src/provider-channel/pricing"
import { reservationUSDForBound } from "../src/spend-catalog"

type Ledger = StandaloneConversationStorage
type CallOptions = { body?: unknown; fence?: string; method?: string; omitFence?: boolean }

const pricing = channelHoldPricing("broker-call")
const holdCostUSD = reservationUSDForBound(channelChargeBoundUSD())

function call(settings: SettingsHandle, path: string, options: CallOptions = {}) {
  const headers: Record<string, string> = {}
  if (!options.omitFence && options.fence !== undefined) headers[STANDALONE_SETTINGS_FENCE_HEADER] = options.fence
  const method = options.method ?? (options.body === undefined ? "GET" : "POST")
  const init: RequestInit = { method, headers }
  if (options.body !== undefined) init.body = JSON.stringify(options.body)
  return settings.fetch("https://settings" + path, init)
}

async function rows(ledger: Pick<Ledger, "transaction">) {
  return ledger.transaction(async (tx) => [...(await tx.list({ limit: 1000 })).entries()]
    .filter(([key]) => key !== "settings")
    .sort(([left], [right]) => left.localeCompare(right)))
}

function reserveBody(conversationID: string, reservationID: string, overrides: Record<string, unknown> = {}) {
  return { conversationID, reservationID, costUSD: holdCostUSD, pricing, ...overrides }
}

function withoutUsageClock(rows: [string, unknown][]) {
  return rows.map(([key, value]) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return [key, value]
    const { updatedAt: _updatedAt, ...rest } = value as Record<string, unknown>
    return [key, rest]
  })
}

test("standalone Settings authority requires a current fence and refuses stale generations without writes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "standalone-settings-fence-"))
  let ledger: Ledger | undefined
  try {
    await provisionStandaloneConversationStorage(directory)
    ledger = await openStandaloneConversationStorage(directory, "tenant:acme:agent:runner")
    await ledger.storage.put("settings", { dailyBudgetUSD: 1 })
    const retired = ledger.fence
    expect(formatLedgerFence(retired)).toMatch(/^[1-9]\d*:[^:]+$/)
    expect(parseLedgerFence(formatLedgerFence(retired))).toEqual(retired)
    for (const invalid of ["", "0:x", "1:", "01:x", "1:a b", "1:a:b"]) expect(parseLedgerFence(invalid)).toBeUndefined()

    const settings = standaloneSettingsHandle(ledger, {})
    const owner = { conversationID: "provider-call-1", reservationID: "call-1" }
    const retiredToken = formatLedgerFence(retired)
    const reserve = reserveBody(owner.conversationID, owner.reservationID)

    expect((await call(settings, "/usage/reserve", { body: reserve, omitFence: true })).status).toBe(403)
    expect((await call(settings, "/usage/reserve", { body: reserve, fence: "malformed" })).status).toBe(403)
    expect((await call(settings, "/usage/reserve", {
      body: reserveBody(owner.conversationID, owner.reservationID, { pricing: { ...pricing, worstCaseUSD: 100 } }),
      fence: retiredToken,
    })).status).toBe(400)
    expect(await rows(ledger)).toEqual([])

    const granted = await call(settings, "/usage/reserve", { body: reserve, fence: retiredToken })
    expect(granted.status).toBe(200)
    const grant = await granted.json() as { ok: boolean; reservationID: string; date: string; priceVersion?: string }
    expect(grant).toMatchObject({ ok: true, reservationID: owner.reservationID, priceVersion: pricing.priceVersion })
    const heldRows = await rows(ledger)
    expect(heldRows).toEqual([[`reservation:${owner.conversationID}`, {
      conversationID: owner.conversationID, reservationID: owner.reservationID, date: grant.date, costUSD: holdCostUSD, pricing,
    }]])

    await ledger.close()
    ledger = await openStandaloneConversationStorage(directory, "tenant:acme:agent:runner")
    expect(ledger.fence.generation).toBe(retired.generation + 1)
    expect(ledger.fence.ownerNonce).not.toBe(retired.ownerNonce)
    const current = standaloneSettingsHandle(ledger, {})
    const currentToken = formatLedgerFence(ledger.fence)
    const usage = { conversationID: owner.conversationID, sessionID: owner.reservationID, sourceID: owner.reservationID,
      date: grant.date, costUSD: 0.01, input: 2, output: 1 }

    const staleCalls: CallOptions[] = [
      { body: reserveBody("provider-other", "other-call"), fence: retiredToken },
      { body: usage, fence: retiredToken },
      { body: { ...owner, date: grant.date }, fence: retiredToken },
      { fence: retiredToken },
      { fence: retiredToken },
    ]
    const paths = [
      "/usage/reserve", "/usage", "/usage/release",
      "/usage/cutover?conversationID=" + encodeURIComponent(owner.conversationID), "/usage/exposure",
    ]
    for (const [index, path] of paths.entries()) {
      const response = await call(current, path, staleCalls[index])
      expect(response.status).toBe(409)
      expect(await response.json()).toMatchObject({ ok: false, code: "stale_generation" })
    }
    expect(await rows(ledger)).toEqual(heldRows)

    expect((await call(current, "/usage", { body: usage, fence: currentToken })).status).toBe(200)
    expect((await call(current, "/usage/release", { body: { ...owner, date: grant.date }, fence: currentToken })).status).toBe(200)
    const settledRows = await rows(ledger)
    const sourceKey = `usage-source:${JSON.stringify([owner.conversationID, owner.reservationID, owner.reservationID])}`
    const aggregateKey = `usage:${grant.date}:${owner.conversationID}`
    const retirementKey = `reservation-retired:${JSON.stringify([owner.conversationID, owner.reservationID])}`
    expect(settledRows.map(([key]) => key)).toEqual([aggregateKey, retirementKey, sourceKey].sort())
    expect(Object.fromEntries(settledRows)[sourceKey]).toMatchObject({
      costUSD: 0.01, input: 2, output: 1, date: grant.date, sourceKind: "native",
      reservedUSD: holdCostUSD, priceVersion: pricing.priceVersion,
    })
    expect(Object.fromEntries(settledRows)[aggregateKey]).toMatchObject({ costUSD: 0.01, input: 2, output: 1, sourced: true })

    expect((await call(current, "/usage", { body: usage, fence: currentToken })).status).toBe(200)
    expect((await call(current, "/usage/release", { body: { ...owner, date: grant.date }, fence: currentToken })).status).toBe(200)
    expect(withoutUsageClock(await rows(ledger))).toEqual(withoutUsageClock(settledRows))
  } finally {
    await ledger?.close().catch(() => {})
    await rm(directory, { recursive: true, force: true })
  }
})

test("fenced broker holds contend on one budget and retain uncertainty without duplicate charge", async () => {
  const directory = await mkdtemp(join(tmpdir(), "standalone-settings-budget-"))
  let ledger: Ledger | undefined
  try {
    await provisionStandaloneConversationStorage(directory)
    ledger = await openStandaloneConversationStorage(directory, "tenant:acme:agent:budget")
    await ledger.storage.put("settings", { dailyBudgetUSD: holdCostUSD })
    const settings = standaloneSettingsHandle(ledger, {})
    const token = formatLedgerFence(ledger.fence)
    const one = { conversationID: "provider-one", reservationID: "call-one", date: "" }
    const two = { conversationID: "provider-two", reservationID: "call-two", date: "" }
    const [first, second] = await Promise.all([
      call(settings, "/usage/reserve", { body: reserveBody(one.conversationID, one.reservationID), fence: token }),
      call(settings, "/usage/reserve", { body: reserveBody(two.conversationID, two.reservationID), fence: token }),
    ])
    expect([first.status, second.status].sort()).toEqual([200, 429])
    const winner = first.status === 200
      ? { owner: one, response: first, loser: second }
      : { owner: two, response: second, loser: first }
    expect(await winner.loser.json()).toMatchObject({ code: "budget_exceeded", budgetUSD: holdCostUSD, reservedUSD: holdCostUSD, spentUSD: 0 })
    const grant = await winner.response.json() as { date: string }
    winner.owner.date = grant.date
    const heldRows = await rows(ledger)
    expect(heldRows).toHaveLength(1)
    expect(heldRows[0]?.[0]).toBe(`reservation:${winner.owner.conversationID}`)

    const otherOwnerToken = formatLedgerFence({ generation: ledger.fence.generation + 1, ownerNonce: "retired-activation" })
    expect((await call(settings, "/usage/release", { body: { ...winner.owner }, fence: otherOwnerToken })).status).toBe(409)
    expect((await call(settings, "/usage", {
      body: { conversationID: winner.owner.conversationID, sessionID: winner.owner.reservationID,
        sourceID: winner.owner.reservationID, date: winner.owner.date, costUSD: 0.01, input: 2, output: 1 },
      fence: otherOwnerToken,
    })).status).toBe(409)
    expect(await rows(ledger)).toEqual(heldRows)

    const usage = { conversationID: winner.owner.conversationID, sessionID: winner.owner.reservationID,
      sourceID: winner.owner.reservationID, date: winner.owner.date, costUSD: 0.01, input: 2, output: 1 }
    expect((await call(settings, "/usage", { body: usage, fence: token })).status).toBe(200)
    expect((await call(settings, "/usage/release", { body: { ...winner.owner }, fence: token })).status).toBe(200)
    const settled = await rows(ledger)
    expect((await call(settings, "/usage", { body: usage, fence: token })).status).toBe(200)
    expect((await call(settings, "/usage/release", { body: { ...winner.owner }, fence: token })).status).toBe(200)
    expect(withoutUsageClock(await rows(ledger))).toEqual(withoutUsageClock(settled))
  } finally {
    await ledger?.close().catch(() => {})
    await rm(directory, { recursive: true, force: true })
  }
})

test("fence request wrapper preserves string inputs and standalone admission stamps its generation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "standalone-settings-admission-"))
  let ledger: Ledger | undefined
  let session: StandaloneSessionAdmission | undefined
  try {
    await provisionStandaloneConversationStorage(directory)
    ledger = await openStandaloneConversationStorage(directory, "tenant:acme:agent:admission")
    await ledger.storage.put("settings", { dailyBudgetUSD: 1 })
    const fenced = fenceSettingsRequest("https://settings/usage", undefined, ledger.fence)
    expect(fenced.input).toBe("https://settings/usage")
    expect(new Headers(fenced.init?.headers).get(STANDALONE_SETTINGS_FENCE_HEADER)).toBe(formatLedgerFence(ledger.fence))

    const conversationID = "tenant:acme:agent:admission:chan:fence"
    const settings = standaloneSettingsHandle(ledger, {})
    session = await openStandaloneSessionAdmission({
      stateDirectory: directory, conversationID, workspaceDirectory: directory, settings,
      recovery: {
        active: () => false, pumping: () => false, pendingUpgrade: async () => false,
        providerRepairPending: async () => false, workspacePending: async () => false, upgradePending: async () => false,
      },
      delivery: { event: async () => {}, count: async () => {}, waitUntil: () => {} },
      beforeDispatch: async () => {},
      openCode: {
        createSession: async () => ({ id: "ses_fence" }),
        getSession: async (id) => ({ id }),
        context: async () => [],
        prompt: async () => ({ accepted: true }),
      },
    })
    await session.startup
    const response = await session.message({ text: "hello" })
    expect(response.status).toBe(200)
    const keys = await ledger.transaction(async (tx) => [...(await tx.list({ limit: 1000 })).keys()])
    expect(keys).toContain(`reservation:${conversationID}`)
  } finally {
    await session?.close().catch(() => {})
    await ledger?.close().catch(() => {})
    await rm(directory, { recursive: true, force: true })
  }
})
