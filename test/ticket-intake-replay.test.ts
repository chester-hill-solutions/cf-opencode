import { createHmac } from "node:crypto"
import { createExecutionContext, env, runInDurableObject, SELF } from "cloudflare:test"
import { afterEach, expect, it, vi } from "vitest"
import worker from "../src/index"
import type { ConversationState } from "../src/state"
import { TICKET_INTAKE_ADMISSION_PATH, TICKET_INTAKE_WEBHOOK_PATH } from "../src/ticket-intake"
import { deriveTicketWebhookSecret } from "../src/ticket-intake-webhook"
import { GITHUB_TOKEN_KEY } from "../src/vault"
import type { WorkspaceRepositoryBinding } from "../src/workspace-repository"
import { accountingPolicyConfig, accountingPolicyStart } from "./helpers/accounting-policy"
import { driveConversationJobs } from "./helpers/conversation-jobs"
import { usageLogResponse } from "./helpers/usage-log"

const ORIGIN = "https://harness.test"
const KEY = "ticket-intake:replay-fixture"
const REPO = "example/ticket-fixture"
const REPOSITORY = `https://github.com/${REPO}`
const ISSUE = 42
const SHA = "a".repeat(40)
const SESSION = "ses_ticket_replay"
const COMMENT = `${REPOSITORY}/issues/${ISSUE}#issuecomment-1`
const REPORT = `Triage published at ${COMMENT}`
const JSON_HEADERS = { "content-type": "application/json" }
const OWNER_HEADERS = { ...JSON_HEADERS, authorization: "Bearer test-token" }

async function signedDelivery() {
  const master = "synthetic-ticket-webhook-key-at-least-32-characters"
  const body = JSON.stringify({
    action: "opened",
    repository: { id: 7, full_name: REPO },
    issue: { number: ISSUE, title: "Synthetic report", body: "Steps", html_url: `${REPOSITORY}/issues/${ISSUE}`, user: { login: "reporter" }, labels: [] },
  })
  const secret = await deriveTicketWebhookSecret(master, REPOSITORY)
  const signature = createHmac("sha256", secret).update(body).digest("hex")
  const bindings = { ...env, TICKET_INTAKE_WEBHOOK_KEY: master, TICKET_INTAKE_REPOSITORY: REPOSITORY, TICKET_INTAKE_CONVERSATION: KEY }
  const deliveryID = crypto.randomUUID()
  return () => worker.fetch(new Request(ORIGIN + TICKET_INTAKE_WEBHOOK_PATH, {
    method: "POST",
    headers: { ...JSON_HEADERS, "x-github-event": "issues", "x-github-delivery": deliveryID, "x-hub-signature-256": `sha256=${signature}` },
    body,
  }), bindings, createExecutionContext())
}

function runtimeFixture() {
  let binding: WorkspaceRepositoryBinding | undefined
  const prompts: string[] = []
  const assistant = () => ({
    id: "assistant_ticket_replay", type: "assistant", finish: "stop", cost: 0.02, tokens: { input: 11, output: 3 },
    time: { created: Date.now(), completed: Date.now() + 1 },
    content: [{ type: "text", text: REPORT }],
  })
  const messages: Array<ReturnType<typeof assistant>> = []
  async function control(request: Request, path: string) {
    if (path === "/status") return Response.json({ initialized: true })
    if (path === "/configure") {
      const configuration = await request.json() as { workspaceRepository?: WorkspaceRepositoryBinding }
      binding = configuration.workspaceRepository
      return Response.json({ ok: true })
    }
    if (path === "/start") {
      return Response.json({ ...accountingPolicyStart, workspaceRepository: { ...binding, status: "bound", baseCommit: SHA } })
    }
    if (path === "/checkpoint") return new Response(null, { status: 204 })
    throw new Error(`Unexpected control request ${request.method} ${path}`)
  }
  return {
    prompts,
    finish: () => { messages.push(assistant()) },
    transport: (port: number) => ({
      async fetch(input: Request | string | URL, init?: RequestInit) {
        const request = new Request(input, init)
        const path = new URL(request.url).pathname
        if (port === 4001) return control(request, path)
        if (path === "/api/config") return Response.json(accountingPolicyConfig)
        if (path === "/api/session") return Response.json({ data: { id: SESSION } })
        if (path === `/api/session/${SESSION}/model`) return new Response(null, { status: 204 })
        if (path === `/api/session/${SESSION}/prompt`) {
          prompts.push(await request.text())
          return Response.json({ data: {} })
        }
        if (path === `/api/session/${SESSION}/context`) return Response.json({ data: messages })
        if (path === `/api/experimental/session/${SESSION}/log`) return usageLogResponse(request, SESSION, messages)
        if (path === `/api/session/${SESSION}/permission`) return Response.json({ data: [] })
        if (path === "/api/event") return new Response("")
        return Response.json({ error: `Unexpected fixture request ${port} ${request.method} ${path}` }, { status: 404 })
      },
    }),
  }
}

function mockGitHub() {
  const comments: Array<{ id: number; body: string; user: { login: string }; html_url: string }> = []
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    if (url.origin === "https://slack.com" && url.pathname === "/api/chat.postMessage") return Response.json({ ok: true })
    expect(url.origin).toBe("https://api.github.com")
    expect(request.headers.get("authorization")).toBe("Bearer synthetic-github-token")
    if (url.pathname === "/user") return Response.json({ login: "fixture-bot" })
    if (url.pathname === `/repos/${REPO}/git/trees/${SHA}`) return Response.json({ tree: [], truncated: false })
    if (url.pathname === `/repos/${REPO}/issues/${ISSUE}/comments`) {
      if (request.method === "GET") return Response.json(comments)
      expect(request.method).toBe("POST")
      const { body } = await request.json() as { body: string }
      const comment = { id: comments.length + 1, user: { login: "fixture-bot" }, body, html_url: COMMENT }
      comments.push(comment)
      return Response.json(comment, { status: 201 })
    }
    throw new Error(`Unexpected fixture request ${request.method} ${url.pathname}`)
  })
  return comments
}

function owner(path: string, body?: unknown) {
  return SELF.fetch(`${ORIGIN}/api/conversations/${encodeURIComponent(KEY)}${path}`, {
    headers: OWNER_HEADERS,
    ...(body === undefined ? {} : { method: "PUT", body: JSON.stringify(body) }),
  })
}

function publish(controlToken: string) {
  return SELF.fetch(`${ORIGIN}/api/agent/triage`, {
    method: "POST",
    headers: { ...JSON_HEADERS, authorization: `Bearer ${controlToken}`, "x-aboiteau-conversation": KEY },
    body: JSON.stringify({ repository: REPOSITORY, issue: ISSUE, ref: SHA, triage: {
      summary: "A synthetic issue for replay acceptance.", priority: null, priorityConfidence: "low",
      priorityReason: "The fixture needs no prioritization.", missingInfo: [], questions: [], codeSections: [],
      nextStep: "Verify the retained turn.",
    } }),
  })
}

afterEach(() => vi.restoreAllMocks())

it("recovers the original ticket turn after its acknowledgement is lost and settles it once", async () => {
  const comments = mockGitHub()
  const container = runtimeFixture()
  const deliver = await signedDelivery()
  const conversation = () => env.CONVERSATION.getByName(KEY)
  const settings = env.SETTINGS.getByName("global")
  expect((await settings.fetch("https://settings/put", { method: "POST", body: JSON.stringify({ streaming: false }) })).status).toBe(200)
  expect((await settings.fetch("https://settings/secrets/put", { method: "POST", body: JSON.stringify({ key: GITHUB_TOKEN_KEY, value: "synthetic-github-token" }) })).status).toBe(200)
  expect((await owner("/workspace/repository", { repository: REPOSITORY, baseBranch: "main", workingBranch: "aboiteau/triage-fixture" })).status).toBe(201)

  async function admission() {
    const response = await conversation().fetch(`https://conversation${TICKET_INTAKE_ADMISSION_PATH}?issue=${ISSUE}`)
    expect(response.status).toBe(202)
    return await response.json() as { conversationKey: string; turnID: string; replayed: true }
  }

  // Observe the Worker accepting the delivery, then drop the response at the sender boundary.
  const firstAttempt = deliver().then(response => {
    expect(response.status).toBe(202)
    throw new Error("fixture lost the acknowledgement")
  })
  await expect(firstAttempt).rejects.toThrow("fixture lost the acknowledgement")
  const accepted = await admission()
  expect(accepted).toEqual({ conversationKey: KEY, turnID: expect.any(String), replayed: true })
  const turnPath = `/turns/${accepted.turnID}`
  expect(await (await owner(turnPath)).json()).toMatchObject({ turn: { id: accepted.turnID, state: "queued" } })
  await expect(runInDurableObject(conversation(), (_instance, runtime) => runtime.abort())).rejects.toThrow(/called abort/)
  expect((await deliver()).status).toBe(202)
  expect(await admission()).toEqual(accepted)

  const { controlToken, reservation } = await runInDurableObject(conversation(), async (instance, runtime) => {
    instance.transport = container.transport
    await driveConversationJobs(instance, runtime.storage, ["admission:retry"], { queued: true })
    const state = await runtime.storage.get<ConversationState>("state")
    expect(state?.phase, state?.queue?.[0]?.lastError).toBe("running")
    return { controlToken: await runtime.storage.get<string>("controlToken"), reservation: state?.budgetReservation }
  })
  expect(await (await owner(turnPath)).json()).toMatchObject({ turn: { id: accepted.turnID, state: "running" } })
  expect(container.prompts).toEqual([expect.stringContaining(`${REPOSITORY}/issues/${ISSUE}`)])
  if (!controlToken || !reservation?.date) throw new Error("ticket dispatch did not retain its control token and usage reservation")
  const publication = await publish(controlToken)
  expect(publication.status).toBe(200)
  expect(await publication.json()).toMatchObject({ published: true, comment: COMMENT })
  container.finish()
  await runInDurableObject(conversation(), (instance, runtime) => driveConversationJobs(instance, runtime.storage, ["turn:observe"]))

  expect((await deliver()).status).toBe(202)
  expect(await admission()).toEqual(accepted)
  expect(await (await owner(turnPath)).json()).toMatchObject({ turn: { id: accepted.turnID, state: "completed", accounting: { state: "settled" } } })
  expect(await (await owner(`${turnPath}/reply`)).json()).toMatchObject({ reply: REPORT, replay: "retained" })
  expect(await (await owner("/turns")).json()).toMatchObject({ queueDepth: 0, turns: [{ id: accepted.turnID }] })
  expect(container.prompts).toHaveLength(1)
  expect(comments).toEqual([expect.objectContaining({ body: expect.stringContaining("<!-- issue-triage:v1 -->"), html_url: COMMENT })])

  const id = conversation().id.toString()
  const ledger = await runInDurableObject(settings, async (_instance, { storage }) => ({
    hold: await storage.get(`reservation:${id}`),
    sources: [...(await storage.list({ prefix: `usage-source:[${JSON.stringify(id)},` })).values()],
    retirements: [...(await storage.list({ prefix: `reservation-retired:[${JSON.stringify(id)},` })).values()],
    total: await storage.get(`usage:${reservation.date}:${id}`),
  }))
  const usage = { costUSD: 0.02, input: 11, output: 3 }
  expect(ledger.hold).toBeUndefined()
  expect(ledger.sources).toEqual([expect.objectContaining(usage)])
  expect(ledger.retirements).toEqual([expect.objectContaining({ reservationID: reservation.reservationID, date: reservation.date, reason: "released" })])
  expect(ledger.total).toMatchObject(usage)
})
