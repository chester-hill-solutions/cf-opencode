import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { createElement, type ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { requestReference } from "../src/recent-requests"
import { refreshSession } from "../web/shared/session"
import { localReference, readRequestPage, type RequestPage } from "../web/workspace/recent-request-data"
import { workSubmissionScope, type PendingSubmission } from "../web/workspace/work-submissions"

// The tests project excludes TSX. The UI project checks the component itself.
const { RequestResults } = await import("../web/workspace/recent-requests" as string) as {
  RequestResults: (props: { view: RequestPage | null; local?: string }) => ReactNode
}

const account = {
  user: { id: "creator", email: "creator@example.invalid" }, session: { id: "session-one" },
  binding: { tenantID: "team", agentID: "ops" }, agentScope: "scope-one", csrfToken: "fake",
}
const row = { acceptedAt: "2026-12-14T01:23:45.000Z", reference: "0123456789abcdef", state: "running" }
const states = ["queued", "accepted", "dispatched", "running", "completed", "failed", "cancelled", "unknown"] as const
const rows = states.map((state, index) => ({
  ...row, reference: index.toString().padStart(16, "0"), state,
}))
let identity: typeof account | undefined
let reply: () => Response | Promise<Response>
let mock: ReturnType<typeof spyOn<typeof globalThis, "fetch">>
const calls: { url: string; init?: RequestInit }[] = []
const signal = new AbortController().signal
const render = (view: RequestPage | null, local?: string) => renderToStaticMarkup(createElement(RequestResults, { view, local }))

beforeEach(async () => {
  identity = account
  calls.length = 0
  reply = () => Response.json({ requests: rows, limited: true })
  mock = spyOn(globalThis, "fetch").mockImplementation(Object.assign(
    async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (String(url) === "/api/session") return identity ? Response.json(identity) : new Response(null, { status: 401 })
      calls.push({ url: String(url), init })
      return reply()
    }, { preconnect: () => {} },
  ))
  await refreshSession(true)
})
afterEach(async () => {
  identity = undefined
  await refreshSession(true)
  mock.mockRestore()
})

test("read-only pages recheck the active account and show only five local times, statuses and references", async () => {
  const first = await readRequestPage(signal)
  if (first.kind !== "ready") throw new Error("Expected a page")
  expect(first.rows).toEqual(rows.slice(0, 5))
  const text = render(first)
  expect(text).toContain("Running")
  expect(text).toContain("Some older requests may be missing")
  expect(text).toContain(new Date(row.acceptedAt).toLocaleString("en-CA", { dateStyle: "medium", timeStyle: "medium" }))
  expect(text).not.toContain("href=")
  expect(text).not.toContain("Matches this tab’s reference")
  expect(render(first, first.rows[0]?.reference).split("Matches this tab’s reference")).toHaveLength(2)
  // A new arrival must not duplicate the last item of the previous page.
  reply = () => Response.json({ requests: [row, ...rows], limited: false })
  const older = await readRequestPage(signal, first.older)
  if (older.kind !== "ready") throw new Error("Expected older requests")
  expect(older.rows).toEqual(rows.slice(5))
  expect(older.older).toBeUndefined()
  for (const state of ["Failed", "Cancelled", "Unknown"]) expect(render(older)).toContain(state)
  const newer = await readRequestPage(signal, older.newer)
  if (newer.kind !== "ready") throw new Error("Expected newer requests")
  expect(newer.rows).toEqual(first.rows)
  reply = () => Response.json({}, { status: 403 })
  expect(await readRequestPage(signal, newer.newer)).toEqual({ kind: "denied" })
  expect(calls).toHaveLength(4)
  for (const { url, init } of calls) {
    expect(url).toBe("/api/recent-requests")
    expect(init).toMatchObject({ method: "GET", credentials: "include", cache: "no-store" })
    expect(init?.body).toBeUndefined()
    const headers = new Headers(init?.headers)
    expect(headers.get("x-aboiteau-agent-scope")).toBe(account.agentScope)
    expect(headers.get("x-aboiteau-session-id")).toBe(account.session.id)
  }
})

test("empty, changed and denied are distinct and never claim that work was not accepted", async () => {
  reply = () => Response.json({ requests: [], limited: false })
  expect(render(await readRequestPage(signal))).toContain("Your request may still be running.")
  expect(render(await readRequestPage(signal, { direction: "older", reference: row.reference }))).toContain("The list changed.")
  for (const status of [403, 409, 503]) {
    reply = () => Response.json({ error: "private-message" }, { status })
    const result = await readRequestPage(signal)
    expect(result.kind).toBe(status === 503 ? "unavailable" : "denied")
    expect(render(result)).not.toContain("private-message")
  }
})

test("an extra private field, invalid state or reference, or oversized page rejects the entire response", async () => {
  for (const requests of [
    [row, { ...row, prompt: "private" }], [{ ...row, state: "stopped" }], [{ ...row, reference: "private" }],
    [{ ...row, acceptedAt: "invalid" }], Array(61).fill(row),
  ]) {
    reply = () => Response.json({ requests, limited: false })
    expect(await readRequestPage(signal)).toEqual({ kind: "unavailable" })
  }
})

test("late results after cancellation or a switch of agent, session or account expose no rows", async () => {
  for (const next of [account, { ...account, agentScope: "scope-two" }, { ...account, session: { id: "session-two" } },
    { ...account, user: { ...account.user, id: "someone-else" } }]) {
    identity = account
    await refreshSession(true)
    const controller = new AbortController()
    const pending = Promise.withResolvers<Response>()
    const started = Promise.withResolvers<void>()
    reply = () => { started.resolve(); return pending.promise }
    const reading = readRequestPage(controller.signal)
    await started.promise
    if (next === account) controller.abort()
    identity = next
    await refreshSession(true)
    pending.resolve(Response.json({ requests: [row], limited: false }))
    expect(await reading).toEqual({ kind: next === account ? "unavailable" : "denied" })
  }
})

test("a local matching hint exists only for the active account and agent's replayable request", async () => {
  const scope = await workSubmissionScope(account.user.id)
  const pending: PendingSubmission = {
    kind: "pending", conversation: "tenant:team:agent:ops:work-1", key: crypto.randomUUID(),
    startedAt: Date.now(), fingerprint: "d".repeat(64),
  }
  expect(await localReference(scope, pending)).toBe(await requestReference(pending.conversation, pending.key))
  expect(await localReference(await workSubmissionScope("someone-else"), pending)).toBeUndefined()
  expect(await localReference(scope, { ...pending, conversation: "tenant:team:agent:other:work-1" })).toBeUndefined()
  expect(await localReference(scope, { ...pending, startedAt: 1 })).toBeUndefined()
  expect(await localReference(scope, { ...pending, kind: "conflict" })).toBeUndefined()
  expect(calls).toHaveLength(0)
})
