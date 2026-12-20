import { startPortableAgentHost } from "../scripts/portable-agent-host"
import { expect, setSystemTime, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  openStandaloneConversationStorage, provisionStandaloneConversationStorage, type StandaloneConversationStorage,
} from "../scripts/standalone-conversation-storage"
import { handleSettingsAccountingRequest } from "../src/settings-usage-ledger"
import { openStandaloneSessionAdmission, type StandaloneSessionAdmission } from "../scripts/standalone-session-admission"
import { makeClient } from "../src/opencode"
import { conversationKey } from "../src/tenancy"
import { agentSettingsName, type SettingsHandle } from "../src/vault"
import { usageLogResponse } from "../test/helpers/usage-log"
import { input } from "./fixtures/fetch-session"
import { allocationReceipt, assertNoAccountingWrite, exerciseAccounting, qualificationLedger } from "../test/helpers/qualification-ledger"

async function sqliteAuthority(directory: string, stores: Set<StandaloneConversationStorage>,
  name: string, dailyBudgetUSD: number) {
  const open = () => openStandaloneConversationStorage(directory, name)
  let store = await open()
  stores.add(store)
  await store.storage.put("settings", { dailyBudgetUSD })
  const requests: string[] = []
  return {
    requests,
    settings: {
      async fetch(input: Request | string | URL, init?: RequestInit) {
        requests.push(new URL(String(input)).pathname)
        const response = await handleSettingsAccountingRequest(new Request(String(input), init), {
          transaction: run => store.transaction(tx => run({ ...tx, async delete(key) { await tx.delete(key) } })),
        }, {})
        if (!response) throw new Error("Missing Settings handler")
        return response
      },
    },
    rows: () => store.transaction(tx => tx.list({ limit: 1000 })),
    async restart() {
      await store.close()
      stores.delete(store)
      store = await open()
      stores.add(store)
    },
  }
}

test("qualifies shared Settings transitions over scoped SQLite through close/reopen", async () => {
  const directory = await mkdtemp(join(tmpdir(), "accounting-"))
  const stores = new Set<StandaloneConversationStorage>()
  try {
    await provisionStandaloneConversationStorage(directory)
    setSystemTime(started)
    const scopes = new Map<string, Awaited<ReturnType<typeof sqliteAuthority>>>()
    const receipt = await exerciseAccounting(async (name, conversationID) => {
      let scope = scopes.get(name)
      if (!scope) {
        scope = await sqliteAuthority(directory, stores, name, 0.1)
        scopes.set(name, scope)
      }
      return {
        ...scope,
        conversationID,
        async withStorage(run) {
          const conversation = await openStandaloneConversationStorage(directory, conversationID)
          try { await run(conversation.storage) } finally { await conversation.close() }
        },
      }
    }, at => setSystemTime(at))
    expect(receipt).toEqual(allocationReceipt)
  } finally {
    setSystemTime()
    for (const store of stores) await store.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("blocks missing authority, a success-only Settings substitute and unexpected sources", () => {
  const owner = { conversationID: "private", reservationID: "operation", date: "2026-12-17" }
  expect(() => qualificationLedger(undefined, owner, "held")).toThrow("Missing or incomplete Settings inventory")
  expect(() => qualificationLedger(new Map(), owner, "held")).toThrow("Missing Settings evidence")
  const rows = new Map<string, unknown>([
    ["reservation:private", { ...owner, costUSD: 0.1 }],
    ["usage-source:unexpected", { costUSD: 0 }],
  ])
  expect(() => qualificationLedger(rows, owner, "held")).toThrow("Extra Settings evidence")
})

const day = "2026-12-16"
const nextDay = "2026-12-17"
const started = Date.parse(day + "T23:59:00Z")
const agent = { tenantID: "first", agentID: "default" }
const sibling = { ...agent, tenantID: "second" }
const pending = async () => false

function terminalLog() {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const messages = [
    { id: "user", type: "user", content: [{ type: "text", text: input.text }] },
    { id: "answer", type: "assistant", finish: "stop", cost: 0.01, time: { created: started + 1000 },
      tokens: { input: 2, output: 1 }, content: [{ type: "text", text: "final" }] },
  ]
  const client = makeClient(async url => {
    const path = new URL(url instanceof Request ? url.url : url).pathname
    if (path.endsWith("/permission")) return Response.json({ data: [] })
    if (path.endsWith("/context")) return Response.json({ data: messages })
    if (!path.endsWith("/log")) throw new Error("Unexpected session read")
    entered.resolve()
    await release.promise
    return usageLogResponse(url, "ses_fixture", messages)
  })
  return { client: () => client, entered: entered.promise, release: release.resolve }
}

function controller(root: string) {
  const sessions = new Set<StandaloneSessionAdmission>()
  const prompts: { conversationID: string; id: string }[] = []
  const workspaceDirectory = join(root, "workspace")
  async function open(conversationID: string, settings: SettingsHandle, log: ReturnType<typeof terminalLog>) {
    const session = await openStandaloneSessionAdmission({
      stateDirectory: root, conversationID, settings, workspaceDirectory,
      recovery: { active: () => false, pumping: () => false, pendingUpgrade: pending,
        workspacePending: pending, upgradePending: pending, providerRepairPending: pending },
      delivery: { async count() {}, async event() {}, waitUntil(work) { void work.catch(() => {}) } },
      async beforeDispatch() {},
      openCode: {
        async createSession({ directory }) {
          expect(directory).toBe(workspaceDirectory)
          return { id: "ses_fixture" }
        },
        async getSession(id) { return { id } },
        async context() { return [] },
        async prompt(_id, _text, options) {
          prompts.push({ conversationID, id: options.id })
          return { accepted: true }
        },
      },
      observation: {
        client: log.client,
        verifyWorkspace: async () => await readFile(join(workspaceDirectory, "version"), "utf8") === "restored",
      },
    })
    sessions.add(session)
    return session
  }
  async function close() {
    await Promise.all([...sessions].map(session => session.close()))
    sessions.clear()
  }
  function held(conversationID: string) {
    const prompt = prompts.find(item => item.conversationID === conversationID)
    if (!prompt?.id.startsWith("msg_")) throw new Error("Missing dispatch")
    return { conversationID, reservationID: prompt.id.slice(4), date: day }
  }
  return { open, close, workspaceDirectory, prompts, held }
}

type Authority = Awaited<ReturnType<typeof sqliteAuthority>>
type Controller = ReturnType<typeof controller>

async function contend(host: Controller, authority: Authority, log: ReturnType<typeof terminalLog>) {
  const contenders = await Promise.all(["one", "two"].map(async thread => {
    const conversationID = conversationKey(agent, thread)
    const session = await host.open(conversationID, authority.settings, log)
    await session.startup
    return { thread, conversationID, session }
  }))
  const results = await Promise.all(contenders.map(async actor => ({ ...actor, response: await actor.session.message(input) })))
  expect(results.map(result => result.response.status).sort()).toEqual([200, 429])
  const winner = results.find(result => result.response.ok)
  const loser = results.find(result => !result.response.ok)
  if (!winner || !loser) throw new Error("Expected one admission")
  expect(await loser.response.json()).toMatchObject({ budgetUSD: 0.1, reservedUSD: 0.1, spentUSD: 0 })
  const { turn } = await winner.response.json() as { turn: { id: string } }
  expect(turn.id).toMatch(/^turn_/)
  const owner = host.held(winner.conversationID)
  qualificationLedger(await authority.rows(), owner, "held")
  return { winner, loser, owner, turn }
}

async function exerciseProxy(session: StandaloneSessionAdmission, ambiguous: boolean) {
  const dispatch = session.providerDispatch()
  if (!dispatch) throw new Error("Missing provider dispatch")
  const saved = globalThis.fetch
  const upstream = "https://provider.example.test/v1/chat/completions"
  let sends = 0
  globalThis.fetch = (async (request: Request) => {
    if (request.url !== upstream) throw new Error("Unexpected upstream")
    sends++
    if (ambiguous) throw new Error("Reply lost")
    return Response.json({ ok: true })
  }) as typeof fetch
  const prior = { ...process.env }
  try {
    process.env.ABOITEAU_PROVIDER_CREDENTIAL = "synthetic"
    process.env.ABOITEAU_PROVIDER_UPSTREAM = upstream
    delete process.env.ABOITEAU_PROVIDER_MODEL
    process.env.ABOITEAU_GIT_CREDENTIAL = "synthetic"
    const proxy = await startPortableAgentHost(".", {
      conversationID: dispatch.conversationID, providerDispatch: dispatch,
      runtime: () => ({ async close() {} }),
    })
    try {
      const provider = Object.values(proxy.config.providers)[0]
      if (!provider) throw new Error("Missing provider")
      const send = () => saved(proxy.providerBase + "/v1/chat/completions", {
        method: "POST", headers: { authorization: "Bearer " + provider.settings.apiKey, "content-type": "application/json" },
        body: JSON.stringify({ model: "portable", stream: false, messages: [] }),
      })
      const scope = { conversationID: dispatch.conversationID, operationID: dispatch.operationID,
        model: "portable", audience: "provider" as const, principal: ambiguous ? sibling : agent, revision: dispatch.generation }
      expect(await dispatch.claim({ ...scope, revision: scope.revision + 1 })).toBe(false)
      expect(await dispatch.claim({ ...scope, operationID: "replaced" })).toBe(false)
      expect(await dispatch.claim({ ...scope, conversationID: "other" })).toBe(false)
      expect(sends).toBe(0)
      const first = await send()
      expect(first.ok).toBe(!ambiguous)
      expect((await send()).ok).toBe(false)
      expect(sends).toBe(1)
    } finally { await proxy.close() }
  } finally {
    globalThis.fetch = saved
    for (const key of ["ABOITEAU_GIT_CREDENTIAL", "ABOITEAU_PROVIDER_CREDENTIAL", "ABOITEAU_PROVIDER_UPSTREAM", "ABOITEAU_PROVIDER_MODEL"]) {
      if (prior[key] === undefined) delete process.env[key]
      else process.env[key] = prior[key]
    }
  }
  return dispatch
}

test("standalone final allocation survives UTC rollover and replacement of the mutable workspace", async () => {
  const root = await mkdtemp(join(tmpdir(), "accounting-rollover-"))
  const stores = new Set<StandaloneConversationStorage>()
  const host = controller(root)
  const old = terminalLog()
  const current = terminalLog()
  try {
    setSystemTime(started)
    await provisionStandaloneConversationStorage(root)
    // Replace only the mutable subtree. SQLite stays in the trusted controller root.
    const replacement = join(root, "snapshot")
    await mkdir(replacement)
    await writeFile(join(replacement, "version"), "restored")
    await mkdir(host.workspaceDirectory)
    await writeFile(join(host.workspaceDirectory, "version"), "current")
    const authority = await sqliteAuthority(root, stores, agentSettingsName(agent), 0.1)
    const { winner, loser, owner, turn } = await contend(host, authority, old)
    const peerID = conversationKey(sibling, winner.thread)
    const peer = await sqliteAuthority(root, stores, agentSettingsName(sibling), 0.1)
    const independent = await host.open(peerID, peer.settings, old)
    await independent.startup
    expect((await independent.message(input)).status).toBe(200)
    const peerRows = await peer.rows()
    qualificationLedger(peerRows, host.held(peerID), "held")
    const original = await exerciseProxy(winner.session, false)
    expect(original.operationID).toBe(owner.reservationID)
    expect(original.reservationDate).toBe(owner.date)
    expect(loser.session.providerDispatch()).toBeUndefined()
    await exerciseProxy(independent, true)
    assertNoAccountingWrite(peerRows, await peer.rows())
    const held = await authority.rows()
    const late = winner.session.observe()
    await old.entered
    await host.close()
    await rename(host.workspaceDirectory, join(root, "discarded"))
    await rename(replacement, host.workspaceDirectory)
    setSystemTime(Date.parse(nextDay + "T00:01:00Z"))
    await Promise.all([authority.restart(), peer.restart()])
    const reopened = await host.open(owner.conversationID, authority.settings, current)
    await current.entered
    assertNoAccountingWrite(held, await authority.rows())
    expect(winner.session.isLive()).toBe(false)
    expect(reopened.isLive()).toBe(true)
    expect(original.active()).toBe(false)
    await expect(startPortableAgentHost(".", { conversationID: owner.conversationID, providerDispatch: original }))
      .rejects.toThrow("Invalid provider activation")
    expect(reopened.providerDispatch()).toBeUndefined()
    const retry = await host.open(loser.conversationID, authority.settings, current)
    await retry.startup
    const refused = await retry.message(input)
    expect(refused.status).toBe(429)
    expect(await refused.json()).toMatchObject({ spentUSD: 0, reservedUSD: 0.1 })
    const wrongDate = await authority.settings.fetch("https://settings/usage/release", {
      method: "POST", body: JSON.stringify({ ...owner, date: nextDay }),
    })
    expect(wrongDate.status).toBe(409)
    authority.requests.length = 0
    old.release()
    await expect(late).rejects.toThrow("Standalone ledger is closing or closed")
    expect(authority.requests).toEqual([])
    assertNoAccountingWrite(held, await authority.rows())
    current.release()
    await reopened.startup
    expect(await (await reopened.replay(input)).json()).toMatchObject({
      replayed: true, turn: { id: turn.id, state: "completed", accounting: { state: "settled" } },
    })
    qualificationLedger(await authority.rows(), owner, "settled")
    expect(authority.requests).toEqual(["/usage", "/usage/release"])
    assertNoAccountingWrite(peerRows, await peer.rows())
    expect(host.prompts).toHaveLength(2)
  } finally {
    setSystemTime()
    old.release()
    current.release()
    await host.close()
    for (const store of stores) await store.close()
    await rm(root, { recursive: true, force: true })
  }
}, 15_000)
