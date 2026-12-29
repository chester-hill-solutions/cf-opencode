import { env, runInDurableObject } from "cloudflare:test"
import { expect, it } from "vitest"
import { AGENT_PREFERENCES_PATH, type AgentPreferences } from "../src/agent-preferences"
import type { HarnessSettings } from "../src/settings"
import type { AgentRef } from "../src/tenancy"
import type { TurnDeadlineAdminConfig } from "../src/turn-deadline"
import { agentSettingsName } from "../src/vault"
import { browserRequest } from "./helpers/agent-switch"
import { A1, AUTH_ORIGIN, B1, browserEnv, browserLogin, prepareIsolationMatrix } from "./helpers/isolation-matrix"
import { join } from "./helpers/objective-record"

const minute = 60_000
const settings = () => env.SETTINGS.getByName(agentSettingsName(A1))
const stored = () => runInDurableObject(settings(), (_, state) => state.storage.get<HarnessSettings>("settings"))

async function read<T>(pending: Promise<Response>, status = 200) {
  const response = await pending
  const body = await response.json<T>()
  expect(response.status).toBe(status)
  return body
}

async function login(agent: AgentRef) {
  const session = await browserLogin(agent.tenantID, agent.agentID)
  const request = new Request(AUTH_ORIGIN + "/api/session", { headers: { cookie: session.cookie } })
  const { user } = await read<{ user: { email: string } }>(browserRequest(browserEnv(), request))
  return { ...agent, ...session, email: user.email }
}

async function configure(turnDeadline: TurnDeadlineAdminConfig) {
  const saved = await read<HarnessSettings>(settings().fetch("https://settings/put", {
    method: "POST", body: JSON.stringify({ turnDeadline }),
  }))
  expect(saved.turnDeadline).toEqual(turnDeadline)
  return saved
}

function editable({ workspaceRepo, workspaceBranch, model, pollSeconds, streaming, version }: AgentPreferences) {
  return { workspaceRepo, workspaceBranch, model, pollSeconds, streaming, expectedVersion: version }
}

async function checkMember(peer: Awaited<ReturnType<typeof join>>["peer"], current: AgentPreferences) {
  const view = await peer.read()
  expect(view.binding).toEqual(A1)
  expect(view.agents).toContainEqual(expect.objectContaining({ ...A1, role: "member" }))
  await read(peer.call(view, "/api/conversations"))
  const denied = { error: "workspace access denied" }
  expect(await read(peer.call(view, AGENT_PREFERENCES_PATH), 403)).toEqual(denied)
  const clear = { ...editable(current), turnDeadlineAgent: null }
  expect(await read(peer.call(view, AGENT_PREFERENCES_PATH, clear, "PUT"), 403)).toEqual(denied)
}

it("allows an owner to clear a dormant deadline override at the current version and refuses a workspace member", async () => {
  await prepareIsolationMatrix()
  const { host, peer } = await join(browserEnv(), await login(A1), await login(B1))
  const home = await host.read()
  expect(home.binding).toMatchObject(A1)
  const get = () => read<AgentPreferences>(host.call(home, AGENT_PREFERENCES_PATH))
  const put = (body: object) => host.call(home, AGENT_PREFERENCES_PATH, body, "PUT")
  const wide = { enabled: true, maxActiveMs: 90 * minute, maxWallMs: 120 * minute }
  await configure(wide)
  const initial = await get()
  const override = { stopAfterMs: 60 * minute }
  const saved = await read<AgentPreferences>(put({ ...editable(initial), turnDeadlineAgent: override }))
  expect(saved).toEqual({ ...initial, turnDeadlineAgent: override, version: initial.version + 1 })

  const disabled = { ...wide, enabled: false, maxActiveMs: 45 * minute }
  const lowered = await configure(disabled)
  expect(lowered).toMatchObject({ turnDeadlineAgent: override, version: saved.version + 1 })
  const dormant = await get()
  expect(dormant).toEqual({ ...saved, version: lowered.version })
  expect(dormant).not.toHaveProperty("turnDeadline")
  const before = await stored()
  await checkMember(peer, dormant)
  expect(await stored()).toEqual(before)
  await read(put({ ...editable(saved), turnDeadlineAgent: null }), 409)
  expect(await stored()).toEqual(before)
  expect(await get()).toEqual(dormant)

  const streaming = !dormant.streaming
  const edited = await read<AgentPreferences>(put({ ...editable(dormant), streaming }))
  expect(edited).toEqual({ ...dormant, streaming, version: dormant.version + 1 })
  const retained = await stored()
  expect(retained).toMatchObject({ turnDeadline: disabled, turnDeadlineAgent: override, version: edited.version })
  const invalid = await read(put({ ...editable(edited), turnDeadlineAgent: { stopAfterMs: 40 * minute } }), 400)
  expect(invalid).toMatchObject({ field: "turnDeadlineAgent" })
  expect(await stored()).toEqual(retained)
  expect(await get()).toEqual(edited)

  const cleared = await read<AgentPreferences>(put({ ...editable(edited), turnDeadlineAgent: null }))
  const expected = { ...edited, version: edited.version + 1 }
  delete expected.turnDeadlineAgent
  expect(cleared).toEqual(expected)
  const after = await stored()
  expect(after).toMatchObject({ turnDeadline: disabled, version: cleared.version })
  expect(after).not.toHaveProperty("turnDeadlineAgent")
  expect(await read(put({ ...editable(cleared), turnDeadlineAgent: null }))).toEqual(cleared)
  expect(await stored()).toEqual(after)

  await expect(runInDurableObject(settings(), (_, state) => state.abort())).rejects.toThrow(/called abort/i)
  expect(await stored()).toEqual(after)
  expect(await get()).toEqual(cleared)
  const enabled = await configure({ ...disabled, enabled: true })
  expect(enabled.version).toBe(cleared.version + 1)
  expect(enabled).not.toHaveProperty("turnDeadlineAgent")
  expect(await get()).toEqual({ ...cleared, version: enabled.version })
})
