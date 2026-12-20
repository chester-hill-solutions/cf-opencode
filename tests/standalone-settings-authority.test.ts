import { makeClient } from "../src/opencode"
import type { ReleaseUsageInput } from "../src/settings-reservations"
import { WORKSPACE_LIFECYCLE_OWNER_KEY } from "../scripts/standalone-workspace-lifecycle"
import { input, sessionMessages } from "./fixtures/fetch-session"
import { usageLogResponse } from "../test/helpers/usage-log"
import { assertNoAccountingWrite, qualificationLedger } from "../test/helpers/qualification-ledger"
import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openStandaloneConversationStorage, provisionStandaloneConversationStorage, type StandaloneConversationStorage } from "../scripts/standalone-conversation-storage"
import {
  createSettingsActivation, fenceSettingsRequest, formatLedgerFence, parseLedgerFence, standaloneSettingsHandle,
  STANDALONE_SETTINGS_ACTIVATION_HEADER, STANDALONE_SETTINGS_FENCE_HEADER, type StandaloneSettingsActivation,
} from "../scripts/standalone-settings-authority"
import { openStandaloneSessionAdmission, type StandaloneSessionAdmission } from "../scripts/standalone-session-admission"
import type { SettingsHandle } from "../src/vault"
import { channelChargeBoundUSD, channelHoldPricing } from "../src/provider-channel/pricing"
import { reservationUSDForBound } from "../src/spend-catalog"

type Ledger = StandaloneConversationStorage
type CallOptions = {
  body?: unknown; fence?: string; activation?: string; method?: string; omitFence?: boolean; omitActivation?: boolean
}

const pricing = channelHoldPricing("broker-call")
const holdCostUSD = reservationUSDForBound(channelChargeBoundUSD())

function call(settings: SettingsHandle, path: string, options: CallOptions = {}) {
  const headers: Record<string, string> = {}
  if (!options.omitFence && options.fence !== undefined) headers[STANDALONE_SETTINGS_FENCE_HEADER] = options.fence
  if (!options.omitActivation && options.activation !== undefined) {
    headers[STANDALONE_SETTINGS_ACTIVATION_HEADER] = options.activation
  }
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

function usageBody(owner: { conversationID: string; reservationID: string; date: string }) {
  return {
    conversationID: owner.conversationID, sessionID: owner.reservationID, sourceID: owner.reservationID,
    date: owner.date, costUSD: 0.01, input: 2, output: 1,
  }
}

function sessionOptions(directory: string, conversationID: string, settings: SettingsHandle) {
  return {
    stateDirectory: directory, conversationID, workspaceDirectory: directory, settings,
    recovery: {
      active: () => false, pumping: () => false, pendingUpgrade: async () => false,
      providerRepairPending: async () => false, workspacePending: async () => false, upgradePending: async () => false,
    },
    delivery: { event: async () => {}, count: async () => {}, waitUntil: () => {} },
    beforeDispatch: async () => {},
    openCode: {
      createSession: async () => ({ id: "ses_fence" }),
      getSession: async (id: string) => ({ id }),
      context: async () => [],
      prompt: async () => ({ accepted: true }),
    },
  } as const
}

test("standalone Settings authority requires a current fence and refuses stale generations without writes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "standalone-settings-fence-"))
  let ledger: Ledger | undefined
  const activations: StandaloneSettingsActivation[] = []
  try {
    await provisionStandaloneConversationStorage(directory)
    ledger = await openStandaloneConversationStorage(directory, "tenant:acme:agent:runner")
    await ledger.storage.put("settings", { dailyBudgetUSD: 1 })
    const retired = ledger.fence
    expect(formatLedgerFence(retired)).toMatch(/^[1-9]\d*:[^:]+$/)
    expect(parseLedgerFence(formatLedgerFence(retired))).toEqual(retired)
    for (const invalid of ["", "0:x", "1:", "01:x", "1:a b", "1:a:b"]) expect(parseLedgerFence(invalid)).toBeUndefined()

    const settings = standaloneSettingsHandle(ledger, {})
    const firstActivation = createSettingsActivation("provider-call-1", () => true)
    activations.push(firstActivation)
    const owner = { conversationID: "provider-call-1", reservationID: "call-1" }
    const retiredToken = formatLedgerFence(retired)
    const reserve = reserveBody(owner.conversationID, owner.reservationID)

    expect((await call(settings, "/usage/reserve", { body: reserve, omitFence: true, activation: firstActivation.token })).status).toBe(403)
    expect((await call(settings, "/usage/reserve", { body: reserve, fence: "malformed", activation: firstActivation.token })).status).toBe(403)
    const missingActivation = await call(settings, "/usage/reserve", { body: reserve, fence: retiredToken, omitActivation: true })
    expect(missingActivation.status).toBe(403)
    expect(await missingActivation.json()).toMatchObject({ code: "settings_activation_required" })
    expect((await call(settings, "/usage/reserve", {
      body: reserveBody(owner.conversationID, owner.reservationID, { pricing: { ...pricing, worstCaseUSD: 100 } }),
      fence: retiredToken, activation: firstActivation.token,
    })).status).toBe(400)
    expect(await rows(ledger)).toEqual([])

    const granted = await call(settings, "/usage/reserve", {
      body: reserve, fence: retiredToken, activation: firstActivation.token,
    })
    expect(granted.status).toBe(200)
    const grant = await granted.json() as { ok: boolean; reservationID: string; date: string; priceVersion?: string }
    expect(grant).toMatchObject({ ok: true, reservationID: owner.reservationID, priceVersion: pricing.priceVersion })
    const heldRows = await rows(ledger)
    expect(heldRows).toEqual([[`reservation:${owner.conversationID}`, {
      conversationID: owner.conversationID, reservationID: owner.reservationID, date: grant.date, costUSD: holdCostUSD, pricing,
    }]])

    await ledger.close()
    firstActivation.retire()
    ledger = await openStandaloneConversationStorage(directory, "tenant:acme:agent:runner")
    expect(ledger.fence.generation).toBe(retired.generation + 1)
    expect(ledger.fence.ownerNonce).not.toBe(retired.ownerNonce)
    const current = standaloneSettingsHandle(ledger, {})
    const currentToken = formatLedgerFence(ledger.fence)
    const currentActivation = createSettingsActivation(owner.conversationID, () => true)
    activations.push(currentActivation)
    const usage = usageBody({ ...owner, date: grant.date })

    const retiredActivationResponse = await call(current, "/usage", {
      body: usage, fence: currentToken, activation: firstActivation.token,
    })
    expect(retiredActivationResponse.status).toBe(409)
    expect(await retiredActivationResponse.json()).toMatchObject({ code: "activation_retired" })
    expect(await rows(ledger)).toEqual(heldRows)

    const staleCalls: CallOptions[] = [
      { body: reserveBody(owner.conversationID, "other-call"), fence: retiredToken },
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
      const response = await call(current, path, { ...staleCalls[index], activation: currentActivation.token })
      expect(response.status).toBe(409)
      expect(await response.json()).toMatchObject({ ok: false, code: "stale_generation" })
    }
    expect(await rows(ledger)).toEqual(heldRows)

    expect((await call(current, "/usage", {
      body: usage, fence: currentToken, activation: currentActivation.token,
    })).status).toBe(200)
    expect((await call(current, "/usage/release", {
      body: { ...owner, date: grant.date }, fence: currentToken, activation: currentActivation.token,
    })).status).toBe(200)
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

    expect((await call(current, "/usage", {
      body: usage, fence: currentToken, activation: currentActivation.token,
    })).status).toBe(200)
    expect((await call(current, "/usage/release", {
      body: { ...owner, date: grant.date }, fence: currentToken, activation: currentActivation.token,
    })).status).toBe(200)
    expect(withoutUsageClock(await rows(ledger))).toEqual(withoutUsageClock(settledRows))
  } finally {
    for (const activation of activations) activation.retire()
    await ledger?.close().catch(() => {})
    await rm(directory, { recursive: true, force: true })
  }
})

test("fenced broker holds contend on one budget and retain uncertainty without duplicate charge", async () => {
  const directory = await mkdtemp(join(tmpdir(), "standalone-settings-budget-"))
  let ledger: Ledger | undefined
  const firstOwner = createSettingsActivation("provider-one", () => true)
  const secondOwner = createSettingsActivation("provider-two", () => true)
  try {
    await provisionStandaloneConversationStorage(directory)
    ledger = await openStandaloneConversationStorage(directory, "tenant:acme:agent:budget")
    await ledger.storage.put("settings", { dailyBudgetUSD: holdCostUSD })
    const settings = standaloneSettingsHandle(ledger, {})
    const token = formatLedgerFence(ledger.fence)
    const one = { conversationID: "provider-one", reservationID: "call-one", date: "" }
    const two = { conversationID: "provider-two", reservationID: "call-two", date: "" }
    const [first, second] = await Promise.all([
      call(settings, "/usage/reserve", { body: reserveBody(one.conversationID, one.reservationID), fence: token, activation: firstOwner.token }),
      call(settings, "/usage/reserve", { body: reserveBody(two.conversationID, two.reservationID), fence: token, activation: secondOwner.token }),
    ])
    expect([first.status, second.status].sort()).toEqual([200, 429])
    const winner = first.status === 200
      ? { owner: one, response: first, loser: second }
      : { owner: two, response: second, loser: first }
    expect(await winner.loser.json()).toMatchObject({ code: "budget_exceeded", budgetUSD: holdCostUSD, reservedUSD: holdCostUSD, spentUSD: 0 })
    const activation = first.status === 200 ? firstOwner : secondOwner
    const grant = await winner.response.json() as { date: string }
    winner.owner.date = grant.date
    const heldRows = await rows(ledger)
    expect(heldRows).toHaveLength(1)
    expect(heldRows[0]?.[0]).toBe(`reservation:${winner.owner.conversationID}`)

    const otherOwnerToken = formatLedgerFence({ generation: ledger.fence.generation + 1, ownerNonce: "retired-activation" })
    expect((await call(settings, "/usage/release", {
      body: { ...winner.owner }, fence: otherOwnerToken, activation: activation.token,
    })).status).toBe(409)
    expect((await call(settings, "/usage", {
      body: usageBody(winner.owner), fence: otherOwnerToken, activation: activation.token,
    })).status).toBe(409)
    expect(await rows(ledger)).toEqual(heldRows)

    const usage = usageBody(winner.owner)
    expect((await call(settings, "/usage", { body: usage, fence: token, activation: activation.token })).status).toBe(200)
    expect((await call(settings, "/usage/release", {
      body: { ...winner.owner }, fence: token, activation: activation.token,
    })).status).toBe(200)
    const settled = await rows(ledger)
    expect((await call(settings, "/usage", { body: usage, fence: token, activation: activation.token })).status).toBe(200)
    expect((await call(settings, "/usage/release", {
      body: { ...winner.owner }, fence: token, activation: activation.token,
    })).status).toBe(200)
    expect(withoutUsageClock(await rows(ledger))).toEqual(withoutUsageClock(settled))
  } finally {
    firstOwner.retire()
    secondOwner.retire()
    await ledger?.close().catch(() => {})
    await rm(directory, { recursive: true, force: true })
  }
})

test("fence request wrapper preserves string and Request headers and admission stamps activation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "standalone-settings-admission-"))
  let ledger: Ledger | undefined
  let session: StandaloneSessionAdmission | undefined
  const activation = createSettingsActivation("test", () => true)
  try {
    await provisionStandaloneConversationStorage(directory)
    ledger = await openStandaloneConversationStorage(directory, "tenant:acme:agent:admission")
    await ledger.storage.put("settings", { dailyBudgetUSD: 1 })
    const fenced = fenceSettingsRequest("https://settings/usage", undefined, ledger.fence, activation.token)
    expect(fenced.input).toBe("https://settings/usage")
    expect(new Headers(fenced.init?.headers).get(STANDALONE_SETTINGS_FENCE_HEADER)).toBe(formatLedgerFence(ledger.fence))
    expect(new Headers(fenced.init?.headers).get(STANDALONE_SETTINGS_ACTIVATION_HEADER)).toBe(activation.token)

    const original = new Request("https://settings/usage", {
      method: "POST", headers: { "x-from-request": "one" }, body: "{}",
    })
    const requestFenced = fenceSettingsRequest(original, { headers: { "x-from-init": "two" } }, ledger.fence, activation.token)
    const stamped = requestFenced.input as Request
    expect(requestFenced.init).toBeUndefined()
    expect(stamped.headers.get("x-from-request")).toBe("one")
    expect(stamped.headers.get("x-from-init")).toBe("two")
    expect(stamped.headers.get(STANDALONE_SETTINGS_FENCE_HEADER)).toBe(formatLedgerFence(ledger.fence))
    expect(stamped.headers.get(STANDALONE_SETTINGS_ACTIVATION_HEADER)).toBe(activation.token)

    const conversationID = "tenant:acme:agent:admission:chan:fence"
    const settings = standaloneSettingsHandle(ledger, {})
    session = await openStandaloneSessionAdmission(sessionOptions(directory, conversationID, settings))
    await session.startup
    const response = await session.message({ text: "hello" })
    expect(response.status).toBe(200)
    const keys = await ledger.transaction(async (tx) => [...(await tx.list({ limit: 1000 })).keys()])
    expect(keys).toContain(`reservation:${conversationID}`)
  } finally {
    activation.retire()
    await session?.close().catch(() => {})
    await ledger?.close().catch(() => {})
    await rm(directory, { recursive: true, force: true })
  }
})

test("closing an activation while a delayed Settings reserve is pending leaves no hold", async () => {
  const directory = await mkdtemp(join(tmpdir(), "standalone-settings-delayed-"))
  let ledger: Ledger | undefined
  let session: StandaloneSessionAdmission | undefined
  try {
    await provisionStandaloneConversationStorage(directory)
    ledger = await openStandaloneConversationStorage(directory, "tenant:acme:agent:delayed")
    await ledger.storage.put("settings", { dailyBudgetUSD: 1 })
    const authority = standaloneSettingsHandle(ledger, {})
    const reached = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const settings: SettingsHandle = {
      async fetch(input, init) {
        const request = input instanceof Request ? input : new Request(String(input), init)
        if (new URL(request.url).pathname === "/usage/reserve") {
          reached.resolve()
          await release.promise
        }
        return authority.fetch(input, init)
      },
    }
    const conversationID = "tenant:acme:agent:delayed:chan:race"
    session = await openStandaloneSessionAdmission(sessionOptions(directory, conversationID, settings))
    await session.startup
    const pending = session.message({ text: "hello" })
    await reached.promise
    const closing = session.close()
    release.resolve()
    const response = await pending
    await closing
    expect(response.ok).toBe(false)
    expect(await rows(ledger)).toEqual([])
  } finally {
    await session?.close().catch(() => {})
    await ledger?.close().catch(() => {})
    await rm(directory, { recursive: true, force: true })
  }
})

test("activation retirement during a Settings transaction rolls back reserve, usage and release before commit", async () => {
  const directory = await mkdtemp(join(tmpdir(), "standalone-settings-commit-race-"))
  let ledger: Ledger | undefined
  const activations: StandaloneSettingsActivation[] = []
  try {
    await provisionStandaloneConversationStorage(directory)
    const activeLedger = await openStandaloneConversationStorage(directory, "tenant:acme:agent:commit-race")
    ledger = activeLedger
    await activeLedger.storage.put("settings", { dailyBudgetUSD: 1 })
    let afterWrite: (() => void) | undefined
    const storage: Pick<Ledger, "transaction"> = {
      transaction(callback, current, expectedFence) {
        return activeLedger.transaction(async (transaction) => {
          const result = await callback(transaction)
          const hook = afterWrite
          afterWrite = undefined
          hook?.()
          return result
        }, current, expectedFence)
      },
    }
    const settings = standaloneSettingsHandle(storage, {})
    const token = formatLedgerFence(ledger.fence)
    async function duringWrite(onWrite: () => void, invoke: () => Promise<Response>) {
      afterWrite = onWrite
      try { return await invoke() } finally { afterWrite = undefined }
    }
    const retirable = (conversationID = "provider-race-usage") => {
      let live = true
      const activation = createSettingsActivation(conversationID, () => live)
      activations.push(activation)
      return { activation, retire: () => { live = false; activation.retire() } }
    }

    const reserveRace = retirable("provider-race-reserve")
    const reserveOwner = { conversationID: "provider-race-reserve", reservationID: "race-reserve" }
    const reserveResponse = await duringWrite(reserveRace.retire, () => call(settings, "/usage/reserve", {
      body: reserveBody(reserveOwner.conversationID, reserveOwner.reservationID),
      fence: token, activation: reserveRace.activation.token,
    }))
    expect(reserveResponse.status).toBe(409)
    expect(await reserveResponse.json()).toMatchObject({ code: "activation_retired" })
    expect(await rows(ledger)).toEqual([])

    const liveActivation = retirable()
    const owner = { conversationID: "provider-race-usage", reservationID: "race-usage", date: "" }
    const grant = await call(settings, "/usage/reserve", {
      body: reserveBody(owner.conversationID, owner.reservationID), fence: token, activation: liveActivation.activation.token,
    })
    expect(grant.status).toBe(200)
    owner.date = (await grant.json() as { date: string }).date
    const heldRows = await rows(ledger)
    expect(heldRows).toHaveLength(1)

    const usageRace = retirable()
    const usageResponse = await duringWrite(usageRace.retire, () => call(settings, "/usage", {
      body: usageBody(owner), fence: token, activation: usageRace.activation.token,
    }))
    expect(usageResponse.status).toBe(409)
    expect(await usageResponse.json()).toMatchObject({ code: "activation_retired" })
    expect(await rows(ledger)).toEqual(heldRows)

    const releaseRace = retirable()
    const releaseResponse = await duringWrite(releaseRace.retire, () => call(settings, "/usage/release", {
      body: { ...owner }, fence: token, activation: releaseRace.activation.token,
    }))
    expect(releaseResponse.status).toBe(409)
    expect(await releaseResponse.json()).toMatchObject({ code: "activation_retired" })
    expect(await rows(ledger)).toEqual(heldRows)
  } finally {
    for (const activation of activations) activation.retire()
    await ledger?.close().catch(() => {})
    await rm(directory, { recursive: true, force: true })
  }
})

function restoredObservation(workspace: string, prompts: string[], created: number) {
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const client = makeClient(async url => {
    const path = new URL(url instanceof Request ? url.url : url).pathname
    if (path.endsWith("/permission")) return Response.json({ data: [] })
    const messages = sessionMessages("acme", prompts[0] ?? "missing").map(row => ({ ...row, time: { created } }))
    if (path.endsWith("/context")) return Response.json({ data: messages })
    if (!path.endsWith("/log")) throw new Error("Unexpected session read")
    entered.resolve()
    await resume.promise
    return usageLogResponse(url, "ses_fence", messages)
  })
  return { entered, resume, observation: {
    client: () => client,
    verifyWorkspace: async () => await readFile(join(workspace, "version"), "utf8") === "restored",
  } }
}

function accountingTap(ledger: Ledger, loseUsage = false) {
  const authority = standaloneSettingsHandle(ledger)
  const posts: { url: string; headers: Headers; body: string }[] = []
  const settings: SettingsHandle = {
    async fetch(input, init) {
      const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init)
      if (request.method === "POST") posts.push({ url: request.url, headers: request.headers, body: await request.clone().text() })
      const response = await authority.fetch(request)
      if (loseUsage && response.ok && new URL(request.url).pathname === "/usage") {
        throw new Error("lost usage acknowledgement")
      }
      return response
    },
  }
  return { settings, authority, posts }
}

async function rejectedWrites(current: ReturnType<typeof accountingTap>, report: { body: string }, owner: ReleaseUsageInput,
  { headers, code }: { headers: Headers; code: string }) {
  for (const [path, body] of [["/usage/release", JSON.stringify(owner)], ["/usage", report.body]] as const) {
    const response = await current.authority.fetch("https://settings" + path, { method: "POST", body, headers })
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code })
  }
}

function assertReconciliation(current: ReturnType<typeof accountingTap>, report: { body: string }, owner: ReleaseUsageInput) {
  expect(current.posts.map(row => new URL(row.url).pathname)).toEqual(["/usage", "/usage/release"])
  expect(current.posts[0]?.body).toEqual(report.body)
  expect(JSON.parse(current.posts[1]?.body ?? "null")).toEqual(owner)
}

test("workspace replacement preserves an unacknowledged charge and fences settlement by restored owner", async () => {
  const root = await mkdtemp(join(tmpdir(), "restore-accounting-"))
  const workspace = join(root, "workspace")
  const scope = "tenant:acme:agent:restore"
  const conversationID = scope + ":chan:original"
  const prompts: string[] = []
  const created = Date.now()
  const old = restoredObservation(workspace, prompts, created)
  let ledger: Ledger | undefined
  let session: StandaloneSessionAdmission | undefined
  let peer: StandaloneSessionAdmission | undefined
  let actor: Ledger | undefined
  const recovered = restoredObservation(workspace, prompts, created)
  const open = (tap: ReturnType<typeof accountingTap>, log: typeof old) => {
    const options = sessionOptions(root, conversationID, tap.settings)
    return openStandaloneSessionAdmission({ ...options, workspaceDirectory: workspace, observation: log.observation,
      openCode: { ...options.openCode, async prompt(_id, _text, options) {
        prompts.push(options.id)
        return { accepted: true }
      } } })
  }
  try {
    await provisionStandaloneConversationStorage(root)
    await mkdir(workspace)
    await writeFile(join(workspace, "version"), "original")
    ledger = await openStandaloneConversationStorage(root, scope)
    await ledger.storage.put("settings", { dailyBudgetUSD: 1 })
    const previous = accountingTap(ledger, true)
    session = await open(previous, old)
    await session.startup
    expect((await session.message(input)).status).toBe(200)
    const hold = await ledger.storage.get<ReleaseUsageInput>("reservation:" + conversationID)
    if (!hold) throw new Error("missing original reservation")
    const owner = { conversationID, reservationID: hold.reservationID, date: hold.date }
    old.resume.resolve()
    await session.observe()
    const report = previous.posts.find(row => row.url.endsWith("/usage"))
    if (!report) throw new Error("missing usage report")
    const before = new Map(await rows(ledger))
    qualificationLedger(before, owner, "reported", "ses_fence")
    const retired = ledger.fence
    await session.close()
    await ledger.close()
    await rename(workspace, join(root, "discarded"))
    await mkdir(workspace)
    await writeFile(join(workspace, "version"), "restored")
    ledger = await openStandaloneConversationStorage(root, scope)
    expect(ledger.fence.generation).toBe(retired.generation + 1)
    expect(ledger.fence.ownerNonce).not.toBe(retired.ownerNonce)
    const current = accountingTap(ledger)
    session = await open(current, recovered)
    await session.startup
    const observing = session.observe()
    await Promise.race([recovered.entered.promise, observing.then(() => { throw new Error("missing reconciliation") })])
    actor = await openStandaloneConversationStorage(root, conversationID)
    expect(await actor.storage.get(WORKSPACE_LIFECYCLE_OWNER_KEY)).toMatchObject({ ...ledger.fence, state: "active" })
    assertNoAccountingWrite(before, new Map(await rows(ledger)))
    await rejectedWrites(current, report, owner, { headers: report.headers, code: "activation_retired" })
    assertNoAccountingWrite(before, new Map(await rows(ledger)))
    const sibling = accountingTap(ledger)
    peer = await openStandaloneSessionAdmission(sessionOptions(root, scope + ":chan:peer", sibling.settings))
    await peer.startup
    expect((await peer.message(input)).status).toBe(200)
    const pending = await rows(ledger)
    const headers = sibling.posts[0]?.headers
    if (!headers) throw new Error("missing peer activation")
    await rejectedWrites(current, report, owner, { headers, code: "activation_owner_mismatch" })
    expect(await rows(ledger)).toEqual(pending)
    recovered.resume.resolve()
    await observing
    expect(await (await session.replay(input)).json()).toMatchObject({ replayed: true,
      turn: { state: "completed", accounting: { state: "settled" } } })
    expect(prompts).toEqual(["msg_" + owner.reservationID])
    assertReconciliation(current, report, owner)
    const settled = new Map(await rows(ledger))
    const peerKey = "reservation:" + scope + ":chan:peer"
    expect(settled.get(peerKey)).toEqual(expect.objectContaining({ conversationID: scope + ":chan:peer" }))
    expect(settled.get(peerKey)).toEqual(new Map(pending).get(peerKey))
    settled.delete(peerKey)
    qualificationLedger(settled, owner, "settled", "ses_fence")
  } finally {
    recovered.resume.resolve()
    await peer?.close()
    await session?.close()
    await actor?.close()
    await ledger?.close()
    await rm(root, { recursive: true, force: true })
  }
})
