import { expect } from "vitest"
import { PINNED_STARTS_HEADER } from "../../src/agent-preferences"
import { agentSettingsName } from "../../src/vault"
import { browser } from "./agent-switch"
import type { Env } from "../../src/env"
import type { WorkspaceTeam } from "../../src/workspace-team"
import { BROWSER_QUESTIONS_HEADER } from "../../src/questions"
import { conversationKey, type AgentRef } from "../../src/tenancy"

const people = "/api/workspace/members"
const send = "/api/workspace/invitations"
const accept = "/api/workspace/accept"
const select = "/api/session/agent"
type Signed = Parameters<typeof browser>[1]
type Actor = { user: Signed; target: AgentRef }
type Offer = { invitationID: string; workspaceID: string; token: string }
function questionProbe(env: Env, guest: Actor, owner: Actor) {
  const context: Env = {
    ...env,
    CONVERSATION: { getByName: () => ({
      fetch: async (_url: string, init?: RequestInit) => Response.json({ access: new Headers(init?.headers).get(BROWSER_QUESTIONS_HEADER) }),
    }) } as unknown as Env["CONVERSATION"],
  }
  const target = encodeURIComponent(conversationKey(owner.target, "work-questions"))
  const invited = browser(context, guest.user)
  return (view: Awaited<ReturnType<typeof invited.read>>) => invited.call(view, `/api/conversations/${target}/questions`)
}

async function verifySelectedPolicy(env: Env, owner: Actor, guest: Actor, view: Parameters<ReturnType<typeof browser>["call"]>[0]) {
  const flags = { [owner.target.tenantID]: { pinnedStarts: true, nameSuggestions: true } }
  const selected = browser({ ...env, WORKSPACE_FEATURE_FLAGS: JSON.stringify(flags) }, guest.user)
  const settings = env.SETTINGS.getByName(agentSettingsName(owner.target))
  await settings.fetch("https://settings/put", { method: "POST", body: JSON.stringify({ dailyBudgetUSD: 4 }) })
  const preferences = await selected.call(view, "/api/agent/preferences")
  expect(preferences.status).toBe(200)
  expect(preferences.headers.get(PINNED_STARTS_HEADER)).toBe("1")
  expect(await (await selected.call(view, "/api/usage?include=pricing")).json()).toMatchObject({ budgetUSD: 4, pricing: { plan: null } })
  expect((await selected.call(view, "/api/agent/name/suggest", {})).status).toBe(403)
}

export async function exerciseTeam(env: Env, owner: Actor, guest: Actor) {
  const host = browser(env, owner.user)
  const invitee = browser(env, guest.user)
  const [own, personal] = await Promise.all([host.read(), invitee.read()])
  const directory = async () => (await host.call(own, people)).json<WorkspaceTeam>()
  const initial = await directory()
  expect(initial).toMatchObject({ role: "owner", workspaceID: owner.target.tenantID })
  const issue = { email: guest.user.email.toUpperCase(), role: "member", expectedRevision: initial.revision }
  expect((await host.call(own, send, { ...issue, role: "owner" })).status).toBe(403)
  const response = await host.call(own, send, issue)
  expect(response.status).toBe(200)
  const { invitationID, workspaceID, token } = await response.json<Offer>()
  const invitation = { invitationID, workspaceID, token }
  expect(JSON.stringify(await directory())).not.toContain(token)
  expect((await host.call(own, send, issue)).status).toBe(409)
  expect((await host.call(own, accept, invitation)).status).toBe(403)
  expect((await invitee.call(personal, accept, { ...invitation, token: "wrong" })).status).toBe(403)
  expect(await (await invitee.call(personal, send + "/preview", invitation)).json()).toMatchObject({ workspaceID, role: "member" })
  expect((await invitee.read()).agents).toHaveLength(1)
  const join = () => invitee.call(personal, accept, invitation)
  expect((await join()).ok).toBe(true)
  expect((await join()).ok).toBe(true)
  // The invite remains safely reviewable if acceptance succeeded but the reply was lost.
  expect(await (await invitee.call(personal, send + "/preview", invitation)).json()).toMatchObject({ workspaceID, role: "member" })
  const linked = await invitee.read()
  expect(linked.binding).toMatchObject(guest.target)
  expect(linked.agents).toContainEqual(expect.objectContaining({ ...owner.target, role: "member" }))
  expect((await invitee.call(personal, select, owner.target)).status).toBe(200)
  const shared = await invitee.read()
  expect(shared.binding).toEqual(owner.target)
  const probe = questionProbe(env, guest, owner)
  expect(await (await probe(shared)).json()).toEqual({ access: "work" })
  expect((await invitee.call(shared, "/api/conversations")).ok).toBe(true)
  const key = encodeURIComponent(conversationKey(owner.target, "work-questions"))
  for (const path of ["/api/agent/integrations", "/api/agent/models", "/api/agent/automations",
    "/api/conversations/" + key + "/workspace/automation", "/api/conversations/" + key + "//workspace/automation"]) {
    expect((await invitee.call(shared, path)).status).toBe(403)
  }
  expect((await invitee.call(shared, "/api/agent/slack-access", {}, "PUT")).status).toBe(403)
  expect((await invitee.call(shared, "/api/agent/integrations/openai/connect/key", { key: "synthetic" })).status).toBe(403)
  expect((await invitee.call(shared, "/api/agent/preferences")).status).toBe(403)
  expect((await invitee.call(shared, "/api/agent/provider-keys")).status).toBe(403)
  expect((await invitee.call(shared, send, issue)).status).toBe(403)
  expect((await invitee.call(personal, people)).status).toBe(409)
  const manage = async (role?: string) => host.call(own, people, {
    userID: guest.user.userID, expectedRevision: (await directory()).revision, ...role ? { role } : {},
  }, role ? "PATCH" : "DELETE")
  expect((await manage("admin")).status).toBe(200)
  expect((await invitee.read()).binding).toBeNull()
  expect((await invitee.call(shared, select, owner.target)).status).toBe(200)
  const admin = await invitee.read()
  expect(await (await probe(admin)).json()).toEqual({ access: "manager" })
  await verifySelectedPolicy(env, owner, guest, admin)
  expect((await invitee.call(admin, "/api/agent/name")).status).toBe(200)
  expect((await invitee.call(admin, "/api/agent/name", {}, "PUT")).status).toBe(403)
  expect((await invitee.call(admin, "/api/conversations/" + key + "/workspace/automation/webhook")).status).toBe(403)
  expect((await invitee.call(admin, "/api/agent/provider-keys")).status).toBe(403)
  expect((await invitee.call(admin, "/api/agent/provider-keys", {
    expectedRevision: "initial", mode: "agent", dailyRequests: 1, expiresDays: 1, name: "Shared",
  })).status).toBe(403)
  const directoryState = await directory()
  const adminInvite = { email: "colleague@example.invalid", expectedRevision: directoryState.revision }
  expect((await invitee.call(admin, send, { ...adminInvite, role: "admin" })).status).toBe(403)
  expect((await invitee.call(admin, send, { ...adminInvite, role: "member" })).status).toBe(200)
  expect((await manage()).ok).toBe(true)
  expect((await probe(admin)).status).toBe(403)
  expect((await invitee.call(admin, "/api/models")).status).toBe(403)
  expect((await invitee.call(admin, "/api/usage?include=pricing")).status).toBe(403)
  expect((await directory()).invitations).toHaveLength(0)
  expect((await invitee.call(admin, "/api/conversations")).status).toBe(403)
  expect((await invitee.call(admin, "/api/agent/preferences")).status).toBe(403)
  expect((await invitee.call(admin, select, guest.target)).status).toBe(200)
  expect((await invitee.call(await invitee.read(), accept, invitation)).status).toBe(403)
}
