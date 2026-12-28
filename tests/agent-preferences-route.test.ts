import { expect, test } from "bun:test"
import type { HarnessSettings } from "../src/settings"

// Load the Worker entry point outside Bun's DOM-only type graph.
const { agentPreferencesRoute } = await import("../src/agent-preferences-route" as string) as {
  agentPreferencesRoute(request: Request, name: string | undefined, settings: HarnessSettings,
    save: (next: HarnessSettings) => Promise<void>): Promise<Response>
}
const name = "tenant:acme:agent:dev"
const editable = { workspaceRepo: "", workspaceBranch: "main", model: "p/m", pollSeconds: 2, streaming: true }
const policy = { dailyBudgetUSD: 8, maxContainers: 2, permissions: { allow: ["pwd"], ask: [], deny: [] } }
const current: HarnessSettings = { ...editable, ...policy, version: 7, onboarding: { providerRevision: 3, githubLogin: "private" } }
const update = { ...editable, expectedVersion: 7 }
const url = "https://example.org/api/agent/preferences"
function put(body: unknown, revision = "3") {
  return new Request(url, { method: "PUT", body: JSON.stringify(body),
    headers: { "x-aboiteau-provider-revision": revision, "x-aboiteau-live-model": "p/new" } })
}
async function unexpected(): Promise<void> { throw new Error("unexpected save") }

test("authorization, unsafe defaults and method precede body consumption", async () => {
  const request = put(update)
  const unsafe = { ...current, workspaceRepo: "https://user:secret@github.com/org/project" }
  const denied = await agentPreferencesRoute(request, undefined, unsafe, unexpected)
  expect(denied.status).toBe(403)
  expect(denied.body).toBeNull()
  const unavailable = await agentPreferencesRoute(request, name, unsafe, unexpected)
  expect(unavailable.status).toBe(503)
  expect(await unavailable.text()).not.toContain("secret")
  expect(request.bodyUsed).toBe(false)
  const post = new Request(url, { method: "POST", body: "bad" })
  expect((await agentPreferencesRoute(post, name, current, unexpected)).status).toBe(405)
  expect(post.bodyUsed).toBe(false)
})

test("GET and unchanged PUT project exactly the public fields in order", async () => {
  for (const request of [new Request(url), put(update)]) {
    const response = await agentPreferencesRoute(request, name, current, unexpected)
    expect(response.headers.get("cache-control")).toBe("private, no-store")
    expect(await response.text()).toBe(JSON.stringify({ ...editable, ...policy, version: 7 }))
  }
})

test("shape, conflict, live approval and field errors have stable precedence", async () => {
  const invalid = { ...update, model: "p/new", streaming: null, pollSeconds: 1, policy: null, internet: null }
  for (const [body, status, field] of [
    [null, 400, undefined], [{ ...invalid, expectedVersion: 1, extra: "\ud800" }, 400, undefined],
    [{ ...invalid, expectedVersion: 1 }, 409, undefined], [invalid, 400, "model"],
    [{ ...invalid, model: "p/m" }, 400, "streaming"], [{ ...update, pollSeconds: 2.5 }, 400, "pollSeconds"],
    [{ ...update, workspaceRepo: "bad", workspaceBranch: "" }, 400, "workspaceRepo"],
    [{ ...update, workspaceBranch: "", internet: null }, 400, "workspaceBranch"],
    [{ ...update, internet: null, policy: null }, 400, "internet"],
  ] as const) {
    const response = await agentPreferencesRoute(put(body, "03"), name, current, unexpected)
    expect(response.status).toBe(status)
    const error = await response.json() as { error: string; field?: string }
    expect(error.field).toBe(field)
    expect(Object.keys(error)).toEqual(field ? ["error", "field"] : ["error"])
  }
})

test("approved model and policy changes save once, preserving absent internet and private state", async () => {
  const saved: HarnessSettings[] = []
  const body = { ...update, model: "p/new", policy: { ...policy, dailyBudgetUSD: 4 } }
  const settings = { ...current, policyBounds: { ...policy, mandatoryDeny: [] } }
  const response = await agentPreferencesRoute(put(body), name, settings, async next => { saved.push(next) })
  expect(saved).toHaveLength(1)
  expect(saved[0]).toStrictEqual({ ...settings, model: "p/new", dailyBudgetUSD: 4, internet: undefined,
    ownerPolicy: { dailyBudgetUSD: 4 }, version: 8, updatedAt: expect.any(Number) })
  expect(await response.text()).toBe(JSON.stringify({ ...editable, model: "p/new", ...policy, dailyBudgetUSD: 4, version: 8, policyBounds: settings.policyBounds }))
})

test("internet-only save preserves the native rejection", async () => {
  const failure = new Error("storage")
  const request = put({ ...update, internet: { mode: "off", hosts: [] } })
  await expect(agentPreferencesRoute(request, name, current, async () => { throw failure })).rejects.toBe(failure)
})
