import { localProviderProxy } from "../scripts/portable-provider-proxy"
import { startPortableAgentHost } from "../scripts/portable-agent-host"
import { expect, setSystemTime, spyOn, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises"
import { inspect } from "node:util"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  openStandaloneConversationStorage, provisionStandaloneConversationStorage, type StandaloneConversationStorage,
} from "../scripts/standalone-conversation-storage"
import { serializeProviderReply } from "../src/provider-channel/protocol"
import { handleSettingsAccountingRequest } from "../src/settings-usage-ledger"
import { openStandaloneSessionAdmission, type StandaloneSessionAdmission } from "../scripts/standalone-session-admission"
import { makeClient } from "../src/opencode"
import { conversationKey } from "../src/tenancy"
import { agentSettingsName, type SettingsHandle } from "../src/vault"
import { usageLogResponse } from "../test/helpers/usage-log"
import { input } from "./fixtures/fetch-session"
import { allocationReceipt, assertNoAccountingWrite, exerciseAccounting, exerciseCapacityScan, qualificationLedger } from "../test/helpers/qualification-ledger"

async function sqliteAuthority(directory: string, stores: Set<StandaloneConversationStorage>,
  name: string, dailyBudgetUSD?: number) {
  const open = () => openStandaloneConversationStorage(directory, name)
  let store = await open()
  stores.add(store)
  if (dailyBudgetUSD !== undefined) await store.storage.put("settings", { dailyBudgetUSD })
  const requests: string[] = []
  let report: string | undefined
  return {
    requests,
    settings: {
      async fetch(input: Request | string | URL, init?: RequestInit) {
        if (String(input) === "https://settings/usage" && typeof init?.body === "string") report = init.body
        requests.push(new URL(String(input)).pathname)
        const response = await handleSettingsAccountingRequest(new Request(String(input), init), {
          transaction: run => store.transaction(tx => run({ ...tx, async delete(key) { await tx.delete(key) } })),
        }, {})
        if (!response) throw new Error("Missing Settings handler")
        return response
      },
    },
    reported: () => report,
    rows: () => store.transaction(tx => tx.list({ limit: 1000 })),
    async seed(rows: ReadonlyMap<string, unknown>) {
      const entries = [...rows]
      for (let offset = 0; offset < entries.length; offset += 100) {
        await store.transaction(async tx => {
          for (const [key, value] of entries.slice(offset, offset + 100)) await tx.put(key, value)
        })
      }
    },
    scan: (prefix: string) => store.transaction(tx => tx.list({ prefix, limit: 1000 })),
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

test.each(["usage", "reservation"] as const)("accounts for row 999 and refuses a full SQLite Settings %s scan without writes", async kind => {
  const directory = await mkdtemp(join(tmpdir(), "accounting-capacity-"))
  const stores = new Set<StandaloneConversationStorage>()
  try {
    await provisionStandaloneConversationStorage(directory)
    setSystemTime(started)
    const authority = await sqliteAuthority(directory, stores, "qualification-capacity-scan", 0.1)
    await exerciseCapacityScan(kind, authority.settings, authority.seed, authority.scan)
  } finally {
    setSystemTime()
    for (const store of stores) await store.close()
    await rm(directory, { recursive: true, force: true })
  }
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

const marker = "qualification-private-" + crypto.randomUUID()

const crashCase = "provider acceptance survives controller SIGKILL before reply with one original charge"
test(crashCase, async () => {
  // Only the child owns the controller and proxy. The receiver outlives both.
  const childRoot = process.env.ABOITEAU_TEST_CRASH_ROOT
  if (childRoot) {
    setSystemTime(started)
    const host = controller(childRoot)
    const authority = await sqliteAuthority(childRoot, new Set(), agentSettingsName(agent), 0.1)
    const { winner, owner, turn } = await contend(host, authority, terminalLog())
    const dispatch = winner.session.providerDispatch()
    if (!dispatch || dispatch.operationID !== owner.reservationID) throw new Error("Missing original dispatch")
    await writeFile(join(childRoot, "original"), JSON.stringify({ owner, turnID: turn.id }), { flag: "wx" })
    const upstream = "https://provider.example.test/v1/chat/completions"
    process.env.ABOITEAU_PROVIDER_UPSTREAM = upstream
    const send = globalThis.fetch
    globalThis.fetch = (async (request: Request) => {
      if (request.url !== upstream) throw new Error("Unexpected upstream")
      return send(`http://127.0.0.1:${Number(process.env.ABOITEAU_TEST_PORT)}/`, {
        method: "POST", headers: request.headers, body: await request.text(), redirect: "manual",
      })
    }) as typeof fetch
    const proxy = await localProviderProxy(host.workspaceDirectory, "portable", dispatch)
    await send(proxy.base + "/v1/chat/completions", {
      method: "POST", headers: { authorization: "Bearer " + proxy.token, "content-type": "application/json" },
      body: JSON.stringify({ model: "portable", stream: false, messages: [] }),
    })
    throw new Error("Provider reply must remain pending")
  }

  const root = await mkdtemp(join(tmpdir(), "accounting-crash-"))
  const stores = new Set<StandaloneConversationStorage>()
  const host = controller(root)
  const log = terminalLog()
  const accepted = Promise.withResolvers<void>()
  const reply = Promise.withResolvers<Response>()
  let sends = 0
  const receiver = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      sends++
      const body = await request.json() as { model?: string }
      if (request.headers.get("authorization") !== "Bearer " + marker || body.model !== "portable") {
        return new Response(null, { status: 403 })
      }
      accepted.resolve()
      return reply.promise
    },
  })
  try {
    await provisionStandaloneConversationStorage(root)
    await mkdir(host.workspaceDirectory)
    await writeFile(join(host.workspaceDirectory, "version"), "restored")
    const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", "test", import.meta.path, "-t", crashCase], {
      env: { HOME: root, ABOITEAU_TEST_CRASH_ROOT: root, ABOITEAU_TEST_PORT: String(receiver.port),
        ABOITEAU_PROVIDER_CREDENTIAL: marker }, stdin: "ignore", stdout: "ignore", stderr: "ignore",
    })
    const timeout = setTimeout(() => child.kill("SIGTERM"), 10_000)
    try {
      await Promise.race([accepted.promise, child.exited.then(() => { throw new Error("Child exited before acceptance") })])
    } finally {
      clearTimeout(timeout)
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
      await child.exited
    }
    expect(child.signalCode).toBe("SIGKILL")
    const { owner, turnID } = JSON.parse(await readFile(join(root, "original"), "utf8"))
    setSystemTime(Date.parse(nextDay + "T00:01:00Z"))
    const authority = await sqliteAuthority(root, stores, agentSettingsName(agent))
    const held = await authority.rows()
    qualificationLedger(held, owner, "held")
    const session = await host.open(owner.conversationID, authority.settings, log)
    await Promise.race([log.entered, session.startup.then(() => { throw new Error("Missing reconciliation") })])
    assertNoAccountingWrite(held, await authority.rows())
    expect(session.providerDispatch()).toBeUndefined()
    log.release()
    await session.startup
    expect(await (await session.replay(input)).json()).toMatchObject({
      replayed: true, turn: { id: turnID, state: "completed", accounting: { state: "settled" } },
    })
    qualificationLedger(await authority.rows(), owner, "settled")
    expect(host.prompts).toHaveLength(0)
    expect(sends).toBe(1)
    expect(authority.requests).toEqual(["/usage/cutover", "/usage", "/usage/release"])
  } finally {
    reply.resolve(new Response(null, { status: 503 }))
    await receiver.stop(true)
    log.release()
    setSystemTime()
    await host.close()
    for (const store of stores) await store.close()
    await rm(root, { recursive: true, force: true })
  }
}, 20_000)

async function agentRequest(env: Record<string, string>, error?: string) {
  const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", join(import.meta.dir, "qualification-provider.ts")],
    { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  if ((out + err).includes(marker) || err || code !== 0) throw new Error("Unsafe or failed broker child")
  const status = error ? 503 : 200
  const lines = out.trim().split("\n")
  expect(lines).toHaveLength(2)
  expect(JSON.parse(lines[0] ?? "")).toMatchObject({ event: "qualification.response", status })
  const report = JSON.parse(lines[1] ?? "")
  expect(report.traces).toEqual([{ requestID: expect.any(String), status }])
  if (error) {
    expect(JSON.parse(report.output)).toEqual({ error })
    expect(report.text).toBeUndefined()
  } else expect(report.text).toBe("Fixture")
}

async function serverRequest(server: Awaited<ReturnType<typeof startPortableAgentHost>>["session"],
  dispatch: NonNullable<ReturnType<StandaloneSessionAdmission["providerDispatch"]>>, lost: boolean) {
  if (!server) throw new Error("No bound runtime")
  await expect(server.prompt("substitution")).rejects.toThrow("Inactive or consumed prompt")
  await server.prompt(input.text)
  await expect(server.prompt(input.text)).rejects.toThrow("Inactive or consumed prompt")
  const events = []
  let retries = 0
  for await (const event of server.log()) {
    events.push(event)
    if (event.type === "session.execution.succeeded" || event.type === "session.execution.failed") break
    // Observe a real SDK retry reaching the spent grant before stopping the server.
    if (event.type === "session.retry.scheduled" && ++retries === 2) break
  }
  const context = await server.context()
  if (JSON.stringify([context, events]).includes(marker)) throw new Error("Operator credential leaked")
  const id = "msg_" + dispatch.operationID
  expect(events.filter(e => e.type === "session.inbox.delivered")).toMatchObject([
    { data: { sessionID: dispatch.sessionID, inboxID: id } },
  ])
  expect(context.filter(m => m.type === "user").map(m => m.id)).toEqual([id])
  const usage = events.filter(e => e.type === "session.step.ended" || e.type === "session.usage.recorded")
  if (lost) {
    expect(retries).toBe(2)
    expect(usage).toHaveLength(0)
  } else {
    expect(events.at(-1)?.type).toBe("session.execution.succeeded")
    expect(events.some(e => e.type === "session.step.first-token")).toBe(true)
    expect(usage).toMatchObject([{ data: { sessionID: dispatch.sessionID, tokens: { input: 2, output: 1 } } }])
    expect(JSON.stringify(context)).toContain("Fixture")
  }
}

async function exerciseProxy(root: string, session: StandaloneSessionAdmission, lost: boolean, mode: "server" | "client") {
  const dispatch = session.providerDispatch()
  if (!dispatch) throw new Error("Missing provider dispatch")
  const saved = globalThis.fetch
  const upstream = "https://provider.example.test/v1/chat/completions"
  let attempts = 0, accepted = 0, streamed = false
  const destination = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const body = await request.json() as { model?: string; stream?: boolean }
      if (request.headers.get("authorization") !== "Bearer " + marker || body.model !== "portable") {
        return new Response(null, { status: 403 })
      }
      streamed = body.stream === true
      accepted++
      return serializeProviderReply({
        kind: "chat", id: "chatcmpl-fixture", created: 1, alias: "portable",
        status: "completed", store: false, background: false, includeUsage: true,
        result: { content: "Fixture", finishReason: "stop", usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } },
      }, body.stream === true)
    },
  })
  // Replace only the final HTTPS transport. Never resolve an external host.
  globalThis.fetch = (async (input: Request | string | URL, init?: RequestInit) => {
    const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init)
    if (new URL(request.url).hostname === "127.0.0.1") return saved(request)
    attempts++
    if (request.url !== upstream) throw new Error("Unexpected upstream")
    const response = await saved(`http://127.0.0.1:${destination.port}/v1/chat/completions`, {
      method: request.method, headers: request.headers, body: await request.text(), redirect: "manual",
    })
    if (lost) {
      await response.arrayBuffer()
      throw new Error("Lost reply " + marker)
    }
    return response
  }) as typeof fetch
  const prior = { ...process.env }
  try {
    delete process.env.ABOITEAU_AGENT_RUNTIME_ENTRYPOINT
    process.env.OPENCODE_DISABLE_AUTOUPDATE = "1"
    process.env.ABOITEAU_PROVIDER_CREDENTIAL = marker
    process.env.ABOITEAU_PROVIDER_UPSTREAM = upstream
    delete process.env.ABOITEAU_PROVIDER_MODEL
    process.env.ABOITEAU_GIT_CREDENTIAL = marker
    const proxy = await startPortableAgentHost(root, {
      conversationID: dispatch.conversationID, providerDispatch: dispatch,
    })
    try {
      expect(proxy.finished).toBeDefined()
      const provider = Object.values(proxy.config.providers)[0]
      if (!provider) throw new Error("Missing provider")
      const send = (model = "portable", token = provider.settings.apiKey) => saved(proxy.providerBase + "/v1/chat/completions", {
        method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: JSON.stringify({ model, stream: false, messages: [] }),
      })
      const scope = { conversationID: dispatch.conversationID, operationID: dispatch.operationID,
        model: "portable", audience: "provider" as const, principal: lost ? agent : sibling, revision: dispatch.generation }
      expect(await dispatch.claim({ ...scope, revision: scope.revision + 1 })).toBe(false)
      expect(await dispatch.claim({ ...scope, operationID: "replaced" })).toBe(false)
      expect(await dispatch.claim({ ...scope, conversationID: "other" })).toBe(false)
      expect(await dispatch.claim({ ...scope, principal: lost ? sibling : agent })).toBe(false)
      expect((await send("other")).status).toBe(403)
      expect((await send("portable", proxy.gitToken)).status).toBe(401)
      setSystemTime(started + 24 * 60 * 60_000 + 1)
      try { expect((await send()).status).toBe(403) }
      finally { setSystemTime(started) }
      expect(attempts).toBe(0)
      expect(JSON.stringify(proxy.env).includes(marker)).toBe(false)
      expect((await readFile(proxy.configPath, "utf8")).includes(marker)).toBe(false)
      if (mode === "server") {
        await serverRequest(proxy.session, dispatch, lost)
        expect(streamed).toBe(true)
      } else await agentRequest(proxy.env, lost ? "provider unavailable" : undefined)
      expect((await send()).ok).toBe(false)
      expect([attempts, accepted]).toEqual([1, 1])
    } finally { await proxy.close() }
    if (lost) await agentRequest(proxy.env, "request unavailable")
    expect(attempts).toBe(1)
  } finally {
    globalThis.fetch = saved
    await destination.stop(true)
    for (const key of ["ABOITEAU_AGENT_RUNTIME_ENTRYPOINT", "OPENCODE_DISABLE_AUTOUPDATE", "ABOITEAU_GIT_CREDENTIAL",
      "ABOITEAU_PROVIDER_CREDENTIAL", "ABOITEAU_PROVIDER_UPSTREAM", "ABOITEAU_PROVIDER_MODEL"]) {
      if (prior[key] === undefined) delete process.env[key]
      else process.env[key] = prior[key]
    }
  }
  return dispatch
}

test.each(["client", "server"] as const)("standalone final allocation survives UTC rollover and replacement of the mutable workspace (%s)", async mode => {
  const root = await mkdtemp(join(tmpdir(), "accounting-rollover-"))
  const stores = new Set<StandaloneConversationStorage>()
  const host = controller(root)
  const old = terminalLog()
  const current = terminalLog()
  const logs = [spyOn(console, "log"), spyOn(console, "warn"), spyOn(console, "error")]
  for (const log of logs) log.mockImplementation(() => {})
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
    const unmetered = await host.open(conversationKey(agent, "unmetered"), {
      async fetch() { return Response.json({ error: "metering unavailable" }, { status: 503 }) },
    }, old)
    await unmetered.startup
    expect((await unmetered.message(input)).status).toBe(503)
    expect(unmetered.providerDispatch()).toBeUndefined()
    expect(host.prompts).toHaveLength(0)
    const { winner, loser, owner, turn } = await contend(host, authority, old)
    const peerID = conversationKey(sibling, winner.thread)
    const peer = await sqliteAuthority(root, stores, agentSettingsName(sibling), 0.1)
    const independent = await host.open(peerID, peer.settings, old)
    await independent.startup
    expect((await independent.message(input)).status).toBe(200)
    const peerRows = await peer.rows()
    qualificationLedger(peerRows, host.held(peerID), "held")
    const original = await exerciseProxy(host.workspaceDirectory, winner.session, true, mode)
    expect(original.operationID).toBe(owner.reservationID)
    expect(original.reservationDate).toBe(owner.date)
    expect(loser.session.providerDispatch()).toBeUndefined()
    await exerciseProxy(host.workspaceDirectory, independent, false, mode)
    assertNoAccountingWrite(peerRows, await peer.rows())
    const held = await authority.rows()
    qualificationLedger(held, owner, "held")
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
    const report = authority.reported()
    if (!report) throw new Error("Missing usage event")
    const settled = await authority.rows()
    const duplicate = await authority.settings.fetch("https://settings/usage", { method: "POST", body: report })
    expect(duplicate.status).toBe(200)
    assertNoAccountingWrite(settled, await authority.rows())
    expect(reopened.providerDispatch()).toBeUndefined()
    assertNoAccountingWrite(peerRows, await peer.rows())
    expect(host.prompts).toHaveLength(2)
    const entries = logs.flatMap(log => log.mock.calls.map(args => inspect(args, { depth: null, maxStringLength: null })))
    expect(entries.some(entry => entry.includes("turn.settled"))).toBe(true)
    expect(entries.some(entry => entry.includes(marker))).toBe(false)
  } finally {
    for (const log of logs) log.mockRestore()
    setSystemTime()
    old.release()
    current.release()
    await host.close()
    for (const store of stores) await store.close()
    await rm(root, { recursive: true, force: true })
  }
  if (mode === "server") console.log("Pinned OpenCode broker: streamed 2+1 tokens; lost ACK accepted once; original hold; one reconciled source; zero resends")
  else console.log("Scoped provider: denied sends 0; accepted before lost reply 1; recovered usage sources 1; duplicate writes 0")
}, 60_000)
