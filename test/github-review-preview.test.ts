import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { env, runInDurableObject, SELF } from "cloudflare:test"
import { ConversationStore } from "../src/state"
import { defaultConversationKey, defaultTenantKey } from "./helpers/tenant-api-key"

const origin = "https://harness.test"
const repository = "https://github.com/example/review-fixture"
const headSHA = "a".repeat(40)
const draft = { pullNumber: 57, reviewer: { kind: "user", id: 42 }, baseBranch: "main", requiredLabels: ["agent-review"] }
const response = {
  number: 57, base: { ref: "main", sha: "b".repeat(40), repo: { id: 1001, full_name: "Example/Review-Fixture" } },
  head: { sha: headSHA }, draft: false, state: "open", labels: [{ name: "agent-review" }],
  requested_reviewers: [{ id: 42 }], requested_teams: [{ id: 453 }],
  title: "PR text stays on GitHub",
}

let tenantKey = ""
beforeEach(async () => { tenantKey = await defaultTenantKey(env) })

function preview(key: string, body: unknown, bearer = tenantKey) {
  return SELF.fetch(`${origin}/api/conversations/${encodeURIComponent(key)}/workspace/automation/github/preview`, {
    method: "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" }, body: JSON.stringify(body),
  })
}

async function selectRepository(key: string) {
  const result = await SELF.fetch(`${origin}/api/conversations/${encodeURIComponent(key)}/workspace/repository`, {
    method: "PUT", headers: { authorization: `Bearer ${tenantKey}`, "content-type": "application/json" },
    body: JSON.stringify({ repository, baseBranch: "main", workingBranch: "review/preview" }),
  })
  expect(result.status).toBe(201)
}

afterEach(() => vi.restoreAllMocks())

it("previews the bound PR head and matching filters without arming a wake or creating a turn", async () => {
  const key = defaultConversationKey("github-review:preview")
  await selectRepository(key)
  const upstream = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    expect(String(url)).toBe("https://api.github.com/repos/example/review-fixture/pulls/57")
    expect(init?.method).toBe("GET")
    return Response.json(response)
  })

  const accepted = await preview(key, draft)
  expect(accepted.status).toBe(200)
  expect(await accepted.json()).toEqual({ repository: "example/review-fixture", pullNumber: 57, headSHA, matched: true, reason: "matched" })
  const missing = await preview(key, { ...draft, reviewer: { kind: "team", id: 453 }, requiredLabels: ["release"] })
  expect(await missing.json()).toMatchObject({ headSHA, matched: false, reason: "missing-labels", missingLabels: ["release"] })
  expect(upstream).toHaveBeenCalledTimes(2)
  await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, state) => {
    const store = new ConversationStore(state.storage)
    expect((await store.get()).queue).toEqual([])
    expect((await store.get()).budgetReservation).toBeUndefined()
    expect((await store.get()).containerStarts).toBeUndefined()
    expect(await state.storage.getAlarm()).toBeNull()
  })
})

it("requires owner authorization and a selected repository before contacting GitHub", async () => {
  const key = defaultConversationKey("github-review:unbound")
  const upstream = vi.spyOn(globalThis, "fetch")
  expect((await preview(key, draft, "wrong-token")).status).toBe(401)
  expect((await preview(key, { ...draft, repository: "other/repo" })).status).toBe(400)
  expect((await preview(key, draft)).status).toBe(409)
  expect(upstream).not.toHaveBeenCalled()
})

it("returns a generic unavailable result for private or unavailable GitHub resources", async () => {
  const key = defaultConversationKey("github-review:unavailable")
  await selectRepository(key)
  vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ message: "upstream details" }, { status: 404 }))
  const result = await preview(key, draft)
  expect(result.status).toBe(503)
  expect(await result.json()).toEqual({ error: "The pull request could not be verified with the connected GitHub access." })
})
