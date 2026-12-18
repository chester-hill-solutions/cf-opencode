import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { env, runInDurableObject, SELF } from "cloudflare:test"
import type { ConversationJobKind, ConversationJobPayload } from "../src/conversation/jobs"
import { AgentProviderStore } from "../src/agent-provider-store"
import { DEFAULT_AGENT, agentSettingsName } from "../src/vault"
import { defaultConversationKey, defaultTenantAuth } from "./helpers/tenant-api-key"

const origin = "https://harness.test"
const ownerHeaders = { authorization: "Bearer test-token", "content-type": "application/json" }
const repositoryURL = "https://github.com/example/review-fixture"
const repository = "example/review-fixture"
const baseSHA = "b".repeat(40)
const headSHA = "a".repeat(40)
const changedHeadSHA = "c".repeat(40)
const deliveryID = () => crypto.randomUUID()

function api(key: string, path: string, options: { method?: string; body?: unknown } = {}) {
  return SELF.fetch(`${origin}/api/conversations/${encodeURIComponent(key)}/workspace/${path}`, {
    method: options.method ?? "GET",
    headers: ownerHeaders,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  })
}

function prSnapshot(currentHead: string) {
  return {
    number: 57,
    base: { ref: "main", sha: baseSHA, repo: { id: 1001, full_name: "Example/Review-Fixture" } },
    head: { sha: currentHead }, draft: false, state: "open", labels: [{ name: "agent-review" }],
    requested_reviewers: [{ id: 42 }], requested_teams: [],
  }
}

const compare = {
  base_commit: { sha: baseSHA },
  merge_base_commit: { sha: baseSHA },
  commits: [{ sha: headSHA, commit: { tree: { sha: "d".repeat(40) } } }],
  files: [{ filename: "src/change.ts", status: "modified", patch: "@@ -1 +1,2 @@\n before\n+after", additions: 1, deletions: 0 }],
}

type Upstream = {
  providerCalls: Array<{ model?: string; messages?: unknown[] }>
  currentHead: string
  pullReads: number
  changeHeadOnPullRead?: number
  providerThrows?: boolean
  pullUnavailable?: boolean
  providerUsage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number }
}

function providerUsage(upstream: Upstream) {
  return {
    prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_tokens_details: { cached_tokens: 0 },
    ...(upstream.providerUsage ?? {}),
  }
}

function mockUpstream(initialHead = headSHA, options: Pick<Upstream, "changeHeadOnPullRead" | "providerThrows" | "pullUnavailable" | "providerUsage"> = {}): Upstream {
  const upstream: Upstream = { providerCalls: [], currentHead: initialHead, pullReads: 0, ...options }
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init)
    const url = new URL(request.url)
    if (url.origin === "https://api.github.com") {
      if (url.pathname === `/repos/${repository}`) return Response.json({ id: 1001, full_name: "Example/Review-Fixture" })
      if (url.pathname === `/repos/${repository}/pulls/57`) {
        upstream.pullReads++
        if (upstream.pullUnavailable) return new Response(null, { status: 404 })
        const currentHead = upstream.pullReads === upstream.changeHeadOnPullRead ? changedHeadSHA : upstream.currentHead
        return Response.json(prSnapshot(currentHead))
      }
      if (url.pathname === `/repos/${repository}/compare/${baseSHA}...${headSHA}`) return Response.json(compare)
      throw new Error(`unexpected synthetic GitHub URL: ${url.href}`)
    }
    if (url.origin === "https://api.openai.com") {
      const body = await request.json() as { model?: string; messages?: unknown[] }
      upstream.providerCalls.push(body)
      if (upstream.providerThrows) throw new Error("synthetic provider connection lost")
      return Response.json({
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Review: src/change.ts adds one line.", refusal: null } }],
        usage: providerUsage(upstream),
      })
    }
    throw new Error(`unexpected external request: ${url.origin}${url.pathname}`)
  })
  return upstream
}

function saveRule(key: string, bindingID: string, enabled: boolean, expectedRevision: number | null) {
  return api(key, "automation/github/review", { method: "PUT", body: {
    enabled, expectedRevision, expectedBindingID: bindingID,
    task: "Review the changed lines", reviewer: { kind: "user", id: 42 }, baseBranch: "main", requiredLabels: ["agent-review"],
  } })
}

async function configureRule(key: string) {
  const bindingResponse = await api(key, "repository", { method: "PUT", body: {
    repository: repositoryURL, baseBranch: "main", workingBranch: "review/github-review-test",
  } })
  expect(bindingResponse.status).toBe(201)
  const { workspaceRepository } = await bindingResponse.json() as { workspaceRepository: { bindingID: string } }
  const saved = await saveRule(key, workspaceRepository.bindingID, true, null)
  expect(saved.status).toBe(200)
  const connection = await (await api(key, "automation/github/review/connection")).json() as { path: string; secret: string; event: string }
  expect(connection.event).toBe("pull_request")
  return { ...connection, bindingID: workspaceRepository.bindingID }
}

function webhookEvent(head: string) {
  return {
    action: "review_requested",
    repository: { id: 1001, full_name: "Example/Review-Fixture" },
    number: 57,
    pull_request: {
      base: { ref: "main", sha: baseSHA, repo: { id: 1001, full_name: "example/review-fixture" } },
      head: { sha: head }, draft: false, state: "open", labels: [{ name: "agent-review" }],
    },
    requested_reviewer: { id: 42 },
  }
}

async function deliver(key: string, connection: { path: string; secret: string }, id: string, event = webhookEvent(headSHA)) {
  const raw = JSON.stringify(event)
  const keyBytes = new TextEncoder().encode(connection.secret)
  const cryptoKey = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(raw)))
  const hex = [...signature].map(value => value.toString(16).padStart(2, "0")).join("")
  return SELF.fetch(`${origin}${connection.path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${hex}`, "x-github-delivery": id, "x-github-event": "pull_request" },
    body: raw,
  })
}

async function deferReviewWake(key: string) {
  await runInDurableObject(env.CONVERSATION.getByName(key), async instance => {
    const scheduler = (instance as unknown as { scheduler: {
      schedule(kind: ConversationJobKind, at: number, payload?: Omit<ConversationJobPayload, "epoch" | "dueAt">, allowSealed?: boolean): Promise<void>
    } }).scheduler
    const schedule = scheduler.schedule.bind(scheduler)
    scheduler.schedule = (kind, at, payload, allowSealed) =>
      schedule(kind, kind === "github-review:run" ? at + 60_000 : at, payload, allowSealed)
  })
}

async function driveReviewJob(key: string) {
  const stub = env.CONVERSATION.getByName(key)
  await runInDurableObject(stub, async (instance, runtime) => {
    await instance.fetch(new Request("https://conversation/health"))
    runtime.storage.sql.exec(
      "UPDATE cf_agents_jobs SET time = ?, running = 0, execution_started_at = NULL WHERE id = ? AND capability = ?",
      Date.now(), "github-review:run", "conversation-jobs",
    )
    await instance.alarm()
    for (let attempt = 0; attempt < 500; attempt++) {
      const claims = await runtime.storage.get<Record<string, unknown>>("conversationJobClaims")
      if (!claims || Object.keys(claims).length === 0) return
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    throw new Error("GitHub review job handoff did not complete")
  })
}

async function eventLog(key: string) {
  return runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, runtime) =>
    await runtime.storage.get<Array<{ event: { type?: string; text?: string } }>>("events") ?? [])
}

beforeEach(async () => {
  ownerHeaders.authorization = (await defaultTenantAuth(env)).authorization
  const store = new AgentProviderStore(env.SETTINGS.getByName(agentSettingsName(DEFAULT_AGENT)), DEFAULT_AGENT, env.VAULT_MASTER_KEY)
  await store.save(await store.load(), "openai", {
    id: "cred_github_review", integrationID: "openai", active: true, label: "Review provider",
    value: { type: "key", key: "sk-fixture-review-provider" },
  })
})

afterEach(() => vi.restoreAllMocks())

describe("GitHub review automation Worker flow", () => {
  it("deduplicates delivery and same-head replay across a durable job restart", async () => {
    const key = defaultConversationKey(`github-review:auto:${crypto.randomUUID()}`)
    const upstream = mockUpstream()
    const connection = await configureRule(key)
    const delivery = deliveryID()
    await deferReviewWake(key)
    expect((await deliver(key, connection, delivery)).status).toBe(202)
    expect((await deliver(key, connection, delivery)).status).toBe(202)
    expect((await deliver(key, connection, deliveryID())).status).toBe(202)
    expect(upstream.providerCalls).toHaveLength(0)
    const queued = await (await api(key, "automation/github/review")).json() as { pending: unknown[] }
    expect(queued.pending).toHaveLength(1)

    const stub = env.CONVERSATION.getByName(key)
    await expect(runInDurableObject(stub, async (_instance, runtime) => runtime.abort())).rejects.toThrow(/called abort/)
    // A same-head delivery with a new GitHub GUID after restart must still hit
    // the durable occurrence marker rather than inserting a second turn.
    expect((await deliver(key, connection, deliveryID())).status).toBe(202)
    await driveReviewJob(key)
    const read = await (await api(key, "automation/github/review")).json() as {
      pending: unknown[]; recent: Array<{ status: string; runID: string; turnID?: string; deliveryID: string; source?: { headSHA: string }; reservation?: { id: string } }>; rule: { repositoryID: number }
    }
    expect(read.pending).toEqual([])
    expect(read.recent).toHaveLength(1)
    expect(read.recent[0]).toMatchObject({ status: "completed", deliveryID: delivery, source: { headSHA }, reservation: { id: expect.any(String) } })
    expect(read.rule.repositoryID).toBe(1001)
    expect(upstream.providerCalls).toHaveLength(1)
    expect(upstream.providerCalls[0]?.model).toBe("fixture-model")
    const replies = (await eventLog(key)).filter(item => item.event.type === "assistant" && item.event.text?.startsWith("Review:"))
    expect(replies).toHaveLength(1)
    const turnID = read.recent[0]?.turnID
    expect(turnID).toBeTruthy()
    if (!turnID) throw new Error("completed review receipt did not retain its turn ID")
    const turnReply = await SELF.fetch(`${origin}/api/conversations/${encodeURIComponent(key)}/turns/${encodeURIComponent(turnID)}/reply`, { headers: ownerHeaders })
    expect(turnReply.status).toBe(200)
    expect(await turnReply.json()).toMatchObject({ reply: "Review: src/change.ts adds one line.", replay: "retained" })

    const ledgerID = await runInDurableObject(env.CONVERSATION.getByName(key), async instance =>
      (instance as unknown as { ctx: { id: { toString(): string } } }).ctx.id.toString() + ":github-review")
    const runID = read.recent[0]?.runID
    expect(runID).toBeTruthy()
    const settings = env.SETTINGS.getByName("tenant:default:agent:default")
    const accounting = await runInDurableObject(settings, async (_instance, runtime) => ({
      source: await runtime.storage.get(`usage-source:${JSON.stringify([ledgerID, "github-review", runID])}`),
      retirement: await runtime.storage.get<{ reason?: string; released?: boolean }>(`reservation-retired:${JSON.stringify([ledgerID, runID])}`),
      hold: await runtime.storage.get(`reservation:${ledgerID}`),
    }))
    expect(accounting.source).toMatchObject({
      input: 100, output: 10, reservedUSD: 0.003,
      priceVersion: "github-review-env-2026-12-18/fixture-model/0.02/-/0.04",
    })
    expect(accounting.retirement).toMatchObject({ reason: "released", released: true })
    expect(accounting.hold).toBeUndefined()
  }, 20_000)

  it("skips a stale changed head before reservation or provider dispatch", async () => {
    const key = defaultConversationKey(`github-review:stale:${crypto.randomUUID()}`)
    const upstream = mockUpstream(changedHeadSHA)
    const connection = await configureRule(key)
    await deferReviewWake(key)
    expect((await deliver(key, connection, deliveryID())).status).toBe(202)
    await driveReviewJob(key)

    const read = await (await api(key, "automation/github/review")).json() as { pending: unknown[]; recent: Array<{ status: string; reason?: string; runID: string }> }
    expect(read.pending).toEqual([])
    expect(read.recent).toMatchObject([{ status: "skipped", reason: "superseded" }])
    expect(upstream.providerCalls).toHaveLength(0)
    expect((await eventLog(key)).filter(item => item.event.type === "assistant")).toHaveLength(0)
    const ledgerID = await runInDurableObject(env.CONVERSATION.getByName(key), async instance =>
      (instance as unknown as { ctx: { id: { toString(): string } } }).ctx.id.toString() + ":github-review")
    const accounting = await runInDurableObject(env.SETTINGS.getByName("tenant:default:agent:default"), async (_instance, runtime) => ({
      hold: await runtime.storage.get("reservation:" + ledgerID),
      retirement: await runtime.storage.get(`reservation-retired:${JSON.stringify([ledgerID, read.recent[0]?.runID])}`),
    }))
    expect(accounting.hold).toBeUndefined()
    expect(accounting.retirement).toBeUndefined()
  })

  it("releases its granted hold when the head moves before final provider dispatch", async () => {
    const key = defaultConversationKey(`github-review:post-reserve-stale:${crypto.randomUUID()}`)
    const upstream = mockUpstream(headSHA, { changeHeadOnPullRead: 3 })
    const connection = await configureRule(key)
    await deferReviewWake(key)
    expect((await deliver(key, connection, deliveryID())).status).toBe(202)
    await driveReviewJob(key)

    const read = await (await api(key, "automation/github/review")).json() as {
      pending: unknown[]; recent: Array<{ runID: string; status: string; reason?: string; reservation?: { id: string } }>
    }
    expect(read.pending).toEqual([])
    expect(read.recent).toMatchObject([{ status: "skipped", reason: "superseded", reservation: { id: expect.any(String) } }])
    expect(upstream.pullReads).toBeGreaterThanOrEqual(3)
    expect(upstream.providerCalls).toHaveLength(0)
    const ledgerID = await runInDurableObject(env.CONVERSATION.getByName(key), async instance =>
      (instance as unknown as { ctx: { id: { toString(): string } } }).ctx.id.toString() + ":github-review")
    const runID = read.recent[0]?.runID
    if (!runID) throw new Error("stale review receipt did not retain its run ID")
    const accounting = await runInDurableObject(env.SETTINGS.getByName("tenant:default:agent:default"), async (_instance, runtime) => ({
      hold: await runtime.storage.get(`reservation:${ledgerID}`),
      retirement: await runtime.storage.get<{ reason?: string; released?: boolean }>(`reservation-retired:${JSON.stringify([ledgerID, runID])}`),
      source: await runtime.storage.get(`usage-source:${JSON.stringify([ledgerID, "github-review", runID])}`),
    }))
    expect(accounting.hold).toBeUndefined()
    expect(accounting.retirement).toMatchObject({ reason: "released", released: true })
    expect(accounting.source).toBeUndefined()
  })

  it("keeps a provider-uncertain reservation across restart and same-head replay without another call", async () => {
    const key = defaultConversationKey(`github-review:provider-uncertain:${crypto.randomUUID()}`)
    const upstream = mockUpstream(headSHA, { providerThrows: true })
    const connection = await configureRule(key)
    await deferReviewWake(key)
    expect((await deliver(key, connection, deliveryID())).status).toBe(202)
    await driveReviewJob(key)

    let read = await (await api(key, "automation/github/review")).json() as {
      pending: unknown[]; unconfirmed: { runID: string; status: string; reservation?: { id: string } } | null
    }
    expect(read.pending).toEqual([])
    expect(read.unconfirmed).toMatchObject({ status: "unconfirmed", reservation: { id: expect.any(String) } })
    expect(upstream.providerCalls).toHaveLength(1)
    const stub = env.CONVERSATION.getByName(key)
    await expect(runInDurableObject(stub, async (_instance, runtime) => runtime.abort())).rejects.toThrow(/called abort/)
    const restartedStub = env.CONVERSATION.getByName(key)
    await runInDurableObject(restartedStub, async instance => instance.fetch(new Request("https://conversation/health")))
    expect((await deliver(key, connection, deliveryID())).status).toBe(202)
    read = await (await api(key, "automation/github/review")).json() as typeof read
    expect(read.unconfirmed).toMatchObject({ status: "unconfirmed" })
    expect(read.pending).toEqual([])
    expect(upstream.providerCalls).toHaveLength(1)

    const ledgerID = await runInDurableObject(restartedStub, async instance =>
      (instance as unknown as { ctx: { id: { toString(): string } } }).ctx.id.toString() + ":github-review")
    const runID = read.unconfirmed?.runID
    if (!runID) throw new Error("unconfirmed receipt did not retain its run ID")
    const accounting = await runInDurableObject(env.SETTINGS.getByName("tenant:default:agent:default"), async (_instance, runtime) => ({
      hold: await runtime.storage.get<{
        reservationID?: string; costUSD?: number
        pricing?: { kind?: string; model?: string; priceVersion?: string; worstCaseUSD?: number }
      }>(`reservation:${ledgerID}`),
      retirement: await runtime.storage.get(`reservation-retired:${JSON.stringify([ledgerID, runID])}`),
      source: await runtime.storage.get(`usage-source:${JSON.stringify([ledgerID, "github-review", runID])}`),
    }))
    expect(accounting.hold).toMatchObject({
      reservationID: runID, costUSD: 0.003,
      pricing: {
        kind: "github-review", model: "openai/fixture-model",
        priceVersion: "github-review-env-2026-12-18/fixture-model/0.02/-/0.04",
      },
    })
    expect(accounting.retirement).toBeUndefined()
    expect(accounting.source).toBeUndefined()
  }, 20_000)

  it("treats provider usage above the declared caps as unknown and retains the hold", async () => {
    const key = defaultConversationKey(`github-review:usage-cap:${crypto.randomUUID()}`)
    const upstream = mockUpstream(headSHA, { providerUsage: { prompt_tokens: 100, completion_tokens: 5_000, total_tokens: 5_100 } })
    const connection = await configureRule(key)
    await deferReviewWake(key)
    expect((await deliver(key, connection, deliveryID())).status).toBe(202)
    await driveReviewJob(key)
    const read = await (await api(key, "automation/github/review")).json() as {
      pending: unknown[]; unconfirmed: { runID: string; status: string } | null
    }
    expect(read.pending).toEqual([])
    expect(read.unconfirmed).toMatchObject({ status: "unconfirmed" })
    expect(upstream.providerCalls).toHaveLength(1)
    const ledgerID = await runInDurableObject(env.CONVERSATION.getByName(key), async instance =>
      (instance as unknown as { ctx: { id: string } }).ctx.id.toString() + ":github-review")
    const runID = read.unconfirmed?.runID
    if (!runID) throw new Error("unconfirmed receipt did not retain its run ID")
    const accounting = await runInDurableObject(env.SETTINGS.getByName("tenant:default:agent:default"), async (_instance, runtime) => ({
      hold: await runtime.storage.get<{ reservationID?: string; pricing?: { priceVersion?: string } }>(`reservation:${ledgerID}`),
      source: await runtime.storage.get(`usage-source:${JSON.stringify([ledgerID, "github-review", runID])}`),
    }))
    expect(accounting.hold?.reservationID).toBe(runID)
    expect(accounting.hold?.pricing?.priceVersion).toContain("github-review-env-2026-12-18/fixture-model")
    expect(accounting.source).toBeUndefined()
  }, 20_000)

  it("normalizes a pre-upgrade review reservation with no existing hold instead of wedging", async () => {
    const key = defaultConversationKey(`github-review:legacy-no-hold:${crypto.randomUUID()}`)
    const upstream = mockUpstream(headSHA)
    const connection = await configureRule(key)
    await deferReviewWake(key)
    expect((await deliver(key, connection, deliveryID())).status).toBe(202)
    const legacyCost = (140_000 * 0.02 + 4_096 * 0.04) / 1_000_000
    type LegacyJournal = {
      pending: Array<{
        runID: string
        phase: string
        reservation?: {
          config: { model: string; inputUSDPerMillion: number; outputUSDPerMillion: number }
          costUSD: number
          pricing?: unknown
          date?: string
          dispatchedDate?: string
        }
      }>
    }
    const legacy = await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, runtime) => {
      const journal = await runtime.storage.get<LegacyJournal>("githubReviewJournal")
      const run = journal?.pending[0]
      if (!journal || !run) throw new Error("Missing queued review")
      run.phase = "reserving"
      run.reservation = {
        config: { model: "fixture-model", inputUSDPerMillion: 0.02, outputUSDPerMillion: 0.04 },
        costUSD: legacyCost,
      }
      await runtime.storage.put("githubReviewJournal", journal)
      return { runID: run.runID }
    })
    await driveReviewJob(key)
    const read = await (await api(key, "automation/github/review")).json() as {
      pending: unknown[]; recent: Array<{ runID: string; status: string; reservation?: { id: string } }>
    }
    expect(read.pending).toEqual([])
    expect(read.recent[0]).toMatchObject({ runID: legacy.runID, status: "completed", reservation: { id: legacy.runID } })
    expect(upstream.providerCalls).toHaveLength(1)
    const ledgerID = await runInDurableObject(env.CONVERSATION.getByName(key), async instance =>
      (instance as unknown as { ctx: { id: string } }).ctx.id.toString() + ":github-review")
    const accounting = await runInDurableObject(env.SETTINGS.getByName("tenant:default:agent:default"), async (_instance, runtime) => ({
      source: await runtime.storage.get<{ reservedUSD?: number; priceVersion?: string }>(
        `usage-source:${JSON.stringify([ledgerID, "github-review", legacy.runID])}`),
      retirement: await runtime.storage.get<{ released?: boolean }>(
        `reservation-retired:${JSON.stringify([ledgerID, legacy.runID])}`),
    }))
    expect(accounting.source).toMatchObject({
      reservedUSD: 0.003,
      priceVersion: "github-review-env-2026-12-18/fixture-model/0.02/-/0.04",
    })
    expect(accounting.retirement).toMatchObject({ released: true })
  }, 20_000)

  it.each([
    ["paused", "skipped", "rule_or_scope_changed"],
    ["revoked", "blocked", "source_unavailable"],
    ["budget", "blocked", "budget_denied"],
  ])("blocks a queued review when its %s gate changes", async (gate, status, reason) => {
    const key = defaultConversationKey(`github-review:${gate}:${crypto.randomUUID()}`)
    const upstream = mockUpstream(headSHA, { pullUnavailable: gate === "revoked" })
    const connection = await configureRule(key)
    await deferReviewWake(key)
    expect((await deliver(key, connection, deliveryID())).status).toBe(202)
    if (gate === "paused") expect((await saveRule(key, connection.bindingID, false, 1)).status).toBe(200)
    if (gate === "budget") {
      const settings = env.SETTINGS.getByName("tenant:default:agent:default")
      const result = await settings.fetch("https://settings/put", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ dailyBudgetUSD: 0.00001 }) })
      expect(result.status).toBe(200)
    }
    await driveReviewJob(key)
    const result = await (await api(key, "automation/github/review")).json()
    expect(result).toMatchObject({ pending: [], recent: [{ status, reason }], unconfirmed: null })
    expect(upstream.providerCalls).toHaveLength(0)
  })
})
