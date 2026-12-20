import { env, runInDurableObject, SELF } from "cloudflare:test"
import { beforeAll, expect, it, vi } from "vitest"
import type { Conversation } from "../src/conversation"
import type { ConversationTurnExecution, ConversationTurnExecutionOptions } from "../src/conversation/turn-execution"
import type { makeClient } from "../src/opencode"
import { ConversationStore } from "../src/state"
import { newTurn } from "../src/turns"
import { fencePendingApprovals } from "../src/conversation/permission-dispatch"
import { REPOSITORY_INSPECTION, type RepositoryPermissionSummary } from "../src/repository-inspection"
import { defaultConversationKey, defaultTenantAuth } from "./helpers/tenant-api-key"

const sessionID = "ses_repository_inspection"
const key = defaultConversationKey("repo:inspection-fixture")
const stub = () => env.CONVERSATION.getByName(key)
const api = `https://harness.test/api/conversations/${encodeURIComponent(key)}`
const headers = { authorization: "Bearer test-token", "content-type": "application/json" }
beforeAll(async () => { headers.authorization = (await defaultTenantAuth(env)).authorization })
const inspect = (id: string, path: string, operation = "read"): RepositoryPermissionSummary => ({ id, sessionID, action: REPOSITORY_INSPECTION, resources: [path], metadata: { operation } })
const shell = { id: "per_shell", sessionID, action: "shell", resources: ["grep -rn marker docs"], metadata: { operation: "read" } }

function inject(instance: Conversation, requests: RepositoryPermissionSummary[], replies: Record<string, unknown>[]) {
  const control = Reflect.get(instance, "controlPlane") as {
    applyRepositoryInspectionGrant(sessionID: string, turnID: string, request: RepositoryPermissionSummary): Promise<boolean>
  }
  const options = Reflect.get(control, "options") as { withClient: (task: (client: ReturnType<typeof makeClient>) => Promise<unknown>) => Promise<unknown> }
  const native = { permission: {
    get: async ({ requestID }: { requestID: string }) => requests.find(request => request.id === requestID),
    reply: async (input: Record<string, unknown>) => { replies.push(input) },
  } } as unknown as ReturnType<typeof makeClient>
  options.withClient = async task => task(native)
  return control
}

function answer(question: string, turnID: string, decision: string) {
  return SELF.fetch(`${api}/questions/${question}`, { method: "POST", headers, body: JSON.stringify({ turnID, decision }) })
}

async function bind(store: ConversationStore) {
  const selected = { repository: "https://github.com/example/inspection", baseBranch: "main", workingBranch: "task/inspection" }
  const bindingID = crypto.randomUUID()
  await store.selectWorkspaceRepository(selected, bindingID)
  expect(await store.acknowledgeWorkspaceRepository({ ...selected, bindingID, schemaVersion: 1, status: "bound", baseCommit: "a".repeat(40) })).toBe(true)
}

it("uses one turn grant for structured requests across restart and never approves a shell request", async () => {
  const turn = newTurn({ state: "running", digest: "fixture", delivery: "queue" })
  const first = inspect("per_first", "README.md")
  const second = inspect("per_second", "docs", "search")
  const protectedRequest = inspect("per_protected", ".env")
  const requests = [first, shell, second, protectedRequest]
  const replies: Record<string, unknown>[] = []
  await runInDurableObject(stub(), async (instance, runtime) => {
    const store = new ConversationStore(runtime.storage)
    await bind(store)
    await store.patch({ phase: "running", sessionID, turnID: turn.id, turns: [turn], pending: Object.fromEntries(requests.map(r => [r.id, sessionID])) })
    inject(instance, requests, replies)
  })
  expect((await answer(shell.id, turn.id, "allow_repository_inspection")).status).toBe(409)
  expect((await answer(first.id, turn.id, "allow_repository_inspection")).status).toBe(204)
  expect(replies).toEqual([{ sessionID, requestID: first.id, decision: "once" }])
  await expect(runInDurableObject(stub(), (_instance, runtime) => runtime.abort())).rejects.toThrow(/called abort/)

  await runInDurableObject(stub(), async (instance, runtime) => {
    const control = inject(instance, requests, replies)
    const apply = (request: RepositoryPermissionSummary) => control.applyRepositoryInspectionGrant(sessionID, turn.id, request)
    expect(await apply(shell)).toBe(false)
    expect(await apply(protectedRequest)).toBe(false)
    expect(await apply(second)).toBe(true)
    expect(await apply(second)).toBe(false)
    const store = new ConversationStore(runtime.storage)
    const receipt = (await store.getTurn(turn.id))?.repositoryInspection
    expect(receipt?.uses.map(use => [use.operation, use.path])).toEqual([["read", "README.md"], ["search", "docs"]])
    expect(receipt?.uses.every(use => use.acknowledgedAt)).toBe(true)
    if (!receipt) throw new Error("Missing grant receipt")
    await store.transitionTurn(turn.id, { repositoryInspection: { ...receipt, expiresAt: Date.now() - 1 } })
    const third = inspect("per_third", "src/index.ts")
    await store.patch({ pending: { [third.id]: sessionID, [shell.id]: sessionID } })
    expect(await apply(third)).toBe(false)
  })
  expect(replies).toHaveLength(2)
  expect((await answer(shell.id, turn.id, "use_repository_tools")).status).toBe(204)
  expect(replies.at(-1)).toMatchObject({ requestID: shell.id, decision: "reject", message: expect.stringContaining("read, grep, or glob") })
})

it("requires a new decision at the original inspection deadline even across restarts", async () => {
  const expiryStub = () => env.CONVERSATION.getByName(`${key}-expiry`)
  const restart = () => expect(runInDurableObject(expiryStub(), (_instance, runtime) => runtime.abort())).rejects.toThrow(/called abort/)
  const first = inspect("per_grant", "README.md")
  const read = inspect("per_read", "src/index.ts")
  const search = inspect("per_search", "docs", "search")
  const expired = inspect("per_expired", "src/app.ts")
  const replies: Record<string, unknown>[] = []
  const { turn, answerFor } = await setupPendingRace("expiry", [first], replies)
  const snapshot = () => runInDurableObject(expiryStub(), async (_instance, runtime) => {
    const store = new ConversationStore(runtime.storage)
    const grant = (await store.getTurn(turn.id))?.repositoryInspection
    if (!grant) throw new Error("Missing inspection grant")
    return { grant, pending: (await store.get()).pending }
  })
  const poll = (...requests: RepositoryPermissionSummary[]) => runInDurableObject(expiryStub(), async instance => {
    inject(instance, requests, replies)
    const execution = Reflect.get(instance, "turnExecution") as ConversationTurnExecution
    const options = Reflect.get(execution, "options") as ConversationTurnExecutionOptions
    const list = vi.fn(async () => requests)
    const client = { session: { context: async () => [{ id: "u1", type: "user" }] }, permission: { list } }
    options.runtime.withClient = async task => task(client as unknown as ReturnType<typeof makeClient>)
    expect(await execution.pumpOnce()).toBe(false)
    expect(list).toHaveBeenCalledOnce()
  })

  expect((await answerFor(first.id, "allow_repository_inspection")).status).toBe(204)
  const { grant } = await snapshot()
  expect(grant.expiresAt - grant.grantedAt).toBe(30 * 60_000)
  await restart()
  const clock = vi.spyOn(Date, "now").mockReturnValue(grant.expiresAt - 1)
  try {
    await poll(read)
    await poll(search)
    const audited = await snapshot()
    expect(audited.pending).toEqual({})
    expect(audited.grant).toEqual({ ...grant, uses: [
      ...grant.uses,
      ...[read, search].map(request => ({
        requestID: request.id, operation: request.metadata?.operation, path: request.resources[0],
        authorizedAt: grant.expiresAt - 1, acknowledgedAt: grant.expiresAt - 1,
      })),
    ] })
    const once = (request: RepositoryPermissionSummary) => ({ sessionID, requestID: request.id, decision: "once" })
    const approved = [first, read, search].map(once)
    expect(replies).toEqual(approved)

    clock.mockReturnValue(grant.expiresAt)
    await poll(expired)
    const awaitingDecision = { grant: audited.grant, pending: { [expired.id]: sessionID } }
    expect(await snapshot()).toEqual(awaitingDecision)
    expect(replies).toEqual(approved)
    await restart()
    clock.mockReturnValue(grant.expiresAt + 1)
    await poll(expired)
    expect(await snapshot()).toEqual(awaitingDecision)
    expect(replies).toEqual(approved)

    expect((await answerFor(expired.id, "once")).status).toBe(204)
    expect(await snapshot()).toEqual(audited)
    const sameRead = { ...expired, id: "per_repeat_read" }
    const next = inspect("per_after_once", "docs", "search")
    const stillPending = { grant: audited.grant, pending: { [sameRead.id]: sessionID, [next.id]: sessionID } }
    await poll(sameRead, next)
    expect(await snapshot()).toEqual(stillPending)
    expect(replies).toEqual([...approved, once(expired)])
    await restart()
    await poll(sameRead, next)
    expect(await snapshot()).toEqual(stillPending)
    expect(replies).toEqual([...approved, once(expired)])
  } finally {
    clock.mockRestore()
  }
})

it("does not carry a current approval into another turn in the same session", async () => {
  const otherKey = `${key}-next-turn`
  const otherStub = env.CONVERSATION.getByName(otherKey)
  const firstTurn = newTurn({ state: "running", digest: "first", delivery: "queue" })
  const nextTurn = newTurn({ state: "running", digest: "next", delivery: "queue" })
  const first = inspect("per_first", "README.md")
  const next = inspect("per_next", ".", "list")
  const replies: Record<string, unknown>[] = []
  await runInDurableObject(otherStub, async (instance, runtime) => {
    const store = new ConversationStore(runtime.storage)
    await bind(store)
    await store.patch({ phase: "running", sessionID, turnID: firstTurn.id, turns: [firstTurn], pending: { [first.id]: sessionID } })
    inject(instance, [first, next], replies)
  })
  const response = await SELF.fetch(`https://harness.test/api/conversations/${encodeURIComponent(otherKey)}/questions/${first.id}`, {
    method: "POST", headers, body: JSON.stringify({ turnID: firstTurn.id, decision: "allow_repository_inspection" }),
  })
  expect(response.status).toBe(204)
  await runInDurableObject(otherStub, async (instance, runtime) => {
    const store = new ConversationStore(runtime.storage)
    await store.transitionTurn(firstTurn.id, { state: "completed", finishedAt: Date.now() })
    const prior = await store.getTurn(firstTurn.id)
    if (!prior) throw new Error("Missing approved turn")
    await store.patch({ turnID: nextTurn.id, turns: [prior, nextTurn], pending: { [next.id]: sessionID } })
    const control = inject(instance, [first, next], replies)
    expect(await control.applyRepositoryInspectionGrant(sessionID, firstTurn.id, next)).toBe(false)
    expect(await control.applyRepositoryInspectionGrant(sessionID, nextTurn.id, next)).toBe(false)
  })
  expect(replies).toHaveLength(1)
})

it("does not reuse an inspection grant after the repository binding changes", async () => {
  const changedKey = `${key}-changed-binding`
  const changedStub = env.CONVERSATION.getByName(changedKey)
  const turn = newTurn({ state: "running", digest: "binding", delivery: "queue" })
  const request = inspect("per_binding", "README.md")
  const replies: Record<string, unknown>[] = []
  await runInDurableObject(changedStub, async (instance, runtime) => {
    const store = new ConversationStore(runtime.storage)
    await bind(store)
    await store.patch({ phase: "running", sessionID, turnID: turn.id, turns: [turn], pending: { [request.id]: sessionID } })
    inject(instance, [request], replies)
  })
  expect((await SELF.fetch(`https://harness.test/api/conversations/${encodeURIComponent(changedKey)}/questions/${request.id}`, {
    method: "POST", headers, body: JSON.stringify({ turnID: turn.id, decision: "allow_repository_inspection" }),
  })).status).toBe(204)

  await runInDurableObject(changedStub, async (instance, runtime) => {
    const state = await new ConversationStore(runtime.storage).get()
    if (!state.workspaceRepository) throw new Error("Missing bound repository fixture")
    await runtime.storage.put("state", {
      ...state,
      workspaceRepository: { ...state.workspaceRepository, bindingID: crypto.randomUUID() },
    })
    const control = inject(instance, [request], replies)
    expect(await control.applyRepositoryInspectionGrant(sessionID, turn.id, request)).toBe(false)
  })
  expect(replies).toHaveLength(1)
})

it("refuses a persistent always decision, records grant bounds, and stops at the audited-use limit", async () => {
  const fenceKey = `${key}-always-fence`
  const fenceStub = env.CONVERSATION.getByName(fenceKey)
  const fenceApi = `https://harness.test/api/conversations/${encodeURIComponent(fenceKey)}`
  const turn = newTurn({ state: "running", digest: "fence", delivery: "queue" })
  const first = inspect("per_fence_first", "README.md")
  const second = inspect("per_fence_second", "docs", "search")
  const third = inspect("per_fence_third", "src/index.ts")
  const requests = [first, second, third]
  const replies: Record<string, unknown>[] = []
  const fenceAnswer = (requestID: string, decision: string) => SELF.fetch(`${fenceApi}/questions/${requestID}`, {
    method: "POST", headers, body: JSON.stringify({ turnID: turn.id, decision }),
  })
  await runInDurableObject(fenceStub, async (instance, runtime) => {
    const store = new ConversationStore(runtime.storage)
    await bind(store)
    await store.patch({ phase: "running", sessionID, turnID: turn.id, turns: [turn], pending: { [first.id]: sessionID } })
    inject(instance, requests, replies)
  })
  // A generic persistent approval must not bypass the turn-scoped grant.
  expect((await fenceAnswer(first.id, "always")).status).toBe(409)
  expect(replies).toHaveLength(0)
  expect((await fenceAnswer(first.id, "allow_repository_inspection")).status).toBe(204)
  expect(replies).toHaveLength(1)

  await runInDurableObject(fenceStub, async (instance, runtime) => {
    const store = new ConversationStore(runtime.storage)
    const state = await store.get()
    const receipt = (await store.getTurn(turn.id))?.repositoryInspection
    if (!receipt || !state.workspaceRepository) throw new Error("Missing grant receipt or binding")
    expect(receipt.expiresAt - receipt.grantedAt).toBe(30 * 60_000)
    expect(receipt.sessionID).toBe(sessionID)
    expect(receipt.bindingID).toBe(state.workspaceRepository.bindingID)
    const control = inject(instance, requests, replies)
    await store.patch({ pending: { [second.id]: sessionID, [third.id]: sessionID } })
    // A foreign session cannot spend the grant.
    expect(await control.applyRepositoryInspectionGrant("ses_other", turn.id, second)).toBe(false)
    // The 200-use audit bound refuses further automatic approvals.
    const seeded = Array.from({ length: 200 }, (_, index) => ({
      requestID: `per_seed_${index}`, path: "seed.md", operation: "read" as const, authorizedAt: 1, acknowledgedAt: 1,
    }))
    await store.transitionTurn(turn.id, { repositoryInspection: { ...receipt, uses: seeded } })
    expect(await control.applyRepositoryInspectionGrant(sessionID, turn.id, second)).toBe(false)
    expect(await control.applyRepositoryInspectionGrant(sessionID, turn.id, third)).toBe(false)
  })
  expect(replies).toHaveLength(1)
})

it("fences the shell redirect after a lost acknowledgement", async () => {
  const turn = newTurn({ state: "running", digest: "redirect-lost", delivery: "queue" })
  const redirectStub = env.CONVERSATION.getByName(`${key}-redirect-lost`)
  const replies: Record<string, unknown>[] = []
  await runInDurableObject(redirectStub, async (instance, runtime) => {
    const store = new ConversationStore(runtime.storage)
    await bind(store)
    await store.patch({ phase: "running", sessionID, turnID: turn.id, turns: [turn], pending: { [shell.id]: sessionID } })
    const control = Reflect.get(instance, "controlPlane") as {
      options: { withClient: (task: (client: ReturnType<typeof makeClient>) => Promise<unknown>) => Promise<unknown> }
    }
    control.options.withClient = async task => task({
      permission: {
        get: async ({ requestID }: { requestID: string }) => requestID === shell.id ? shell : undefined,
        reply: async (input: Record<string, unknown>) => {
          replies.push(input)
          throw new Error("lost acknowledgement")
        },
      },
    } as unknown as ReturnType<typeof makeClient>)
    const internal = (body: unknown) => instance.fetch(new Request("https://conversation/permission", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    }))
    const first = await internal({ requestID: shell.id, decision: "use_repository_tools" })
    expect(first.status).toBe(503)
    expect(await first.json()).toEqual({ error: "permission_dispatch_unknown" })
    const second = await internal({ requestID: shell.id, decision: "use_repository_tools" })
    expect(second.status).toBe(503)
    expect(await second.json()).toEqual({ error: "permission_dispatch_unknown" })
  })
  expect(replies).toHaveLength(1)
})

it("allows the non-effectful shell redirect to clear pending after a stop fence", async () => {
  const turn = newTurn({ state: "running", digest: "redirect-stopped", delivery: "queue" })
  const stoppedStub = env.CONVERSATION.getByName(`${key}-redirect-stopped`)
  const grant = inspect("per_stopped_grant", "README.md")
  const replies: Record<string, unknown>[] = []
  await runInDurableObject(stoppedStub, async (instance, runtime) => {
    const store = new ConversationStore(runtime.storage)
    await bind(store)
    await store.patch({
      phase: "running", sessionID, turnID: turn.id, turns: [turn],
      pending: { [shell.id]: sessionID, [grant.id]: sessionID },
    })
    expect(await store.markTurnStopRequested(turn.id)).toBe(true)
    await fencePendingApprovals(runtime.storage, await store.get())
    inject(instance, [shell, grant], replies)
    const internal = (body: unknown) => instance.fetch(new Request("https://conversation/permission", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    }))
    const redirected = await internal({ requestID: shell.id, decision: "use_repository_tools" })
    expect(redirected.status).toBe(200)
    expect(await redirected.json()).toEqual({ ok: true })
    expect(replies).toEqual([expect.objectContaining({ requestID: shell.id, decision: "reject" })])
    expect((await store.get()).pending).toEqual({ [grant.id]: sessionID })
    // Stopped approval grants remain blocked; only the non-effectful rejection clears pending.
    const grantResponse = await internal({ requestID: grant.id, decision: "allow_repository_inspection" })
    expect(grantResponse.status).toBe(409)
    expect(await grantResponse.json()).toEqual({ error: "not_pending" })
    expect(replies).toHaveLength(1)
  })
  expect(replies).toHaveLength(1)
})

it("routes Slack-dispatched scoped decisions through the internal permission route", async () => {
  const turn = newTurn({ state: "running", digest: "fixture", delivery: "queue" })
  const first = inspect("per_slack_first", "README.md")
  const requests = [first, shell]
  const replies: Record<string, unknown>[] = []
  const slackStub = env.CONVERSATION.getByName(`${key}-slack-route`)
  await runInDurableObject(slackStub, async (instance, runtime) => {
    const store = new ConversationStore(runtime.storage)
    await bind(store)
    await store.patch({ phase: "running", sessionID, turnID: turn.id, turns: [turn], pending: Object.fromEntries(requests.map(r => [r.id, sessionID])) })
    inject(instance, requests, replies)
  })
  const internal = (body: unknown) => runInDurableObject(slackStub, instance => instance.fetch(new Request("https://conversation/permission", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  })))
  const granted = await internal({ requestID: first.id, decision: "allow_repository_inspection" })
  expect(granted.status).toBe(200)
  expect(await granted.json()).toEqual({ ok: true })
  expect(replies).toEqual([{ sessionID, requestID: first.id, decision: "once" }])
  const redirected = await internal({ requestID: shell.id, decision: "use_repository_tools" })
  expect(redirected.status).toBe(200)
  expect(replies.at(-1)).toMatchObject({ requestID: shell.id, decision: "reject", message: expect.stringContaining("read, grep, or glob") })
  const replayed = await internal({ requestID: first.id, decision: "allow_repository_inspection" })
  expect(replayed.status).toBe(404)
  expect(replies).toHaveLength(2)
})

/** PE-2: the same pending request answered from two clients — first answer wins, the loser is refused without a second runtime reply. */
async function setupPendingRace(suffix: string, requests: RepositoryPermissionSummary[], replies: Record<string, unknown>[]) {
  const turn = newTurn({ state: "running", digest: "fixture", delivery: "queue" })
  const raceStub = env.CONVERSATION.getByName(`${key}-${suffix}`)
  await runInDurableObject(raceStub, async (instance, runtime) => {
    const store = new ConversationStore(runtime.storage)
    await bind(store)
    await store.patch({ phase: "running", sessionID, turnID: turn.id, turns: [turn], pending: Object.fromEntries(requests.map(r => [r.id, sessionID])) })
    inject(instance, requests, replies)
  })
  const internal = (body: unknown) => runInDurableObject(raceStub, instance => instance.fetch(new Request("https://conversation/permission", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  })))
  const raceApi = `https://harness.test/api/conversations/${encodeURIComponent(`${key}-${suffix}`)}`
  const answerFor = (requestID: string, decision: string) => SELF.fetch(`${raceApi}/questions/${requestID}`, {
    method: "POST", headers, body: JSON.stringify({ turnID: turn.id, decision }),
  })
  return { turn, internal, answerFor }
}

const genericRequest = (id: string): RepositoryPermissionSummary => ({ id, sessionID, action: "external_directory", resources: ["/tmp"] })

it("competing generic permission answers across HTTP and Slack: first wins in both orders", async () => {
  const httpFirst = genericRequest("per_race_http_first")
  const repliesA: Record<string, unknown>[] = []
  const a = await setupPendingRace("race-http-first", [httpFirst], repliesA)
  expect((await a.answerFor(httpFirst.id, "once")).status).toBe(204)
  expect(repliesA).toEqual([{ sessionID, requestID: httpFirst.id, decision: "once" }])
  expect((await a.internal({ requestID: httpFirst.id, decision: "once" })).status).toBe(404)
  expect(repliesA).toHaveLength(1)

  const slackFirst = genericRequest("per_race_slack_first")
  const repliesB: Record<string, unknown>[] = []
  const b = await setupPendingRace("race-slack-first", [slackFirst], repliesB)
  const slackWin = await b.internal({ requestID: slackFirst.id, decision: "once" })
  expect(slackWin.status).toBe(200)
  expect(await slackWin.json()).toEqual({ ok: true })
  expect(repliesB).toEqual([{ sessionID, requestID: slackFirst.id, decision: "once" }])
  const httpSecond = await b.answerFor(slackFirst.id, "once")
  expect(httpSecond.status).toBe(409)
  expect(await httpSecond.json()).toMatchObject({ error: "not_pending" })
  expect(repliesB).toHaveLength(1)
})

it("competing scoped inspection answers across HTTP and Slack: first wins in both orders", async () => {
  const httpFirst = inspect("per_race_scoped_http", "README.md")
  const repliesA: Record<string, unknown>[] = []
  const a = await setupPendingRace("race-scoped-http-first", [httpFirst], repliesA)
  expect((await a.answerFor(httpFirst.id, "allow_repository_inspection")).status).toBe(204)
  expect(repliesA).toEqual([{ sessionID, requestID: httpFirst.id, decision: "once" }])
  expect((await a.internal({ requestID: httpFirst.id, decision: "allow_repository_inspection" })).status).toBe(404)
  expect(repliesA).toHaveLength(1)

  const slackFirst = inspect("per_race_scoped_slack", "README.md")
  const repliesB: Record<string, unknown>[] = []
  const b = await setupPendingRace("race-scoped-slack-first", [slackFirst], repliesB)
  const slackWin = await b.internal({ requestID: slackFirst.id, decision: "allow_repository_inspection" })
  expect(slackWin.status).toBe(200)
  expect(repliesB).toEqual([{ sessionID, requestID: slackFirst.id, decision: "once" }])
  const httpSecond = await b.answerFor(slackFirst.id, "allow_repository_inspection")
  expect(httpSecond.status).toBe(409)
  expect(await httpSecond.json()).toMatchObject({ error: "not_pending" })
  expect(repliesB).toHaveLength(1)
})
