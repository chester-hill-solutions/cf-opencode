import { expect, test } from "bun:test"
import { activeAgent, scopeKey, sessionAgents, type BrowserAgent } from "../web/shared/agent-scope"
import type { BrowserSession } from "../web/shared/session"
import { parseInvitation } from "../web/settings/workspace-invite"

const agent: BrowserAgent = { tenantID: "one", agentID: "default", name: "Agent", role: "member",
  workspaceName: "First", personal: false, slack: false }
const session: BrowserSession = { user: { id: "owner", email: "me@example.invalid" }, session: { id: "session" },
  agents: [agent], binding: { tenantID: "one", agentID: "default" }, agentScope: "A", csrfToken: "fixture" }

test("role and workspace changes isolate Work and Settings even while the agent ID stays the same", () => {
  expect(activeAgent(session)).toEqual(agent)
  expect(sessionAgents([{ ...agent, role: "platform-admin" }])).toBeNull()
  expect(scopeKey({ ...session, agents: [{ ...agent, role: "admin" }] })).not.toEqual(scopeKey(session))
  expect(scopeKey({ ...session, binding: { tenantID: "two", agentID: "default" } })).not.toEqual(scopeKey(session))
  expect(scopeKey({ ...session, agents: [{ ...agent, name: "Renamed" }] })).toEqual(scopeKey(session))
})

test("invitation pages accept only the three opaque fields and reject redirects or malformed fragments", () => {
  const token = "fixture-opaque-token"
  const link = "#invite=one.invitation." + token
  expect(parseInvitation(link)).toEqual({ workspaceID: "one", invitationID: "invitation", token })
  for (const value of ["", "#invite=.invitation." + token, "#invite=one.id", "?invite=x.y." + token, link + "&next=/", link + ".extra"]) {
    expect(parseInvitation(value)).toBeUndefined()
  }
})
