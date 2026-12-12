import { expect, spyOn, test } from "bun:test"
import { createElement, type ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { refreshSession, switchAgent, type BrowserSession } from "../web/shared/session"

// Use the same runtime boundary as ui-auth so the test project need not compile TSX.
const { AgentSwitcher } = await import("../web/shared/agent-switcher" as string) as {
  AgentSwitcher: (props: { dirty?: boolean; confirmDiscard?: string; disabled?: boolean }) => ReactNode
}
const render = (props = {}) => renderToStaticMarkup(createElement(AgentSwitcher, props))

test("agent controls follow verified access, including a revoked selection with only a personal agent left", async () => {
  const personal = { tenantID: "mine", agentID: "default", name: "Mine", personal: true, slack: false }
  const shared = { tenantID: "team", agentID: "default", name: "Team", personal: false, slack: true }
  const session: BrowserSession = {
    user: { id: "viewer", email: "viewer@example.com" },
    session: { id: "fixture-session" },
    csrfToken: "fixture-csrf",
    binding: personal,
    agentScope: "initial",
    agents: [personal, shared],
  }
  let signedIn = true
  const writes: unknown[] = []
  const mock = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(input) === "/api/session") return signedIn ? Response.json(session) : new Response(null, { status: 401 })
    writes.push(JSON.parse(String(init?.body)))
    return new Response(null, { status: 403 })
  }, { preconnect() {} }) as typeof fetch)
  try {
    await refreshSession(true)
    expect(render()).toContain("Shared with Slack")
    expect(render()).toContain("mine/default")
    expect(render()).not.toContain("fixture-csrf")
    expect(render({ dirty: true })).toContain("Save or discard")
    expect(render({ disabled: true })).toContain("Finish the current action")
    expect(render({ dirty: true, confirmDiscard: "Close?" })).not.toContain("Save or discard")
    expect(writes).toEqual([])
    const requested = { tenantID: shared.tenantID, agentID: shared.agentID }
    await expect(switchAgent(requested)).rejects.toMatchObject({ status: 403 })
    expect(writes).toEqual([requested])
    expect(render()).toContain("<strong>Mine</strong>")

    session.binding = null
    session.agents = [personal]
    await refreshSession(true)
    expect(render()).toContain("no longer available")
    expect(render()).toContain("Switch agent")
    expect(render()).not.toContain("team/default")
    session.binding = personal
    await refreshSession(true)
    expect(render()).not.toContain("Switch agent")
  } finally {
    signedIn = false
    await refreshSession(true)
    mock.mockRestore()
  }
  expect(render()).toBe("")
})
