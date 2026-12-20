import { env as platformEnv, runInDurableObject } from "cloudflare:test"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  GITHUB_CONSENT_METADATA_KEY,
  GITHUB_CONSENT_OPERATION,
  GITHUB_CONSENT_REFERENCE,
  githubConsentDecisionPath,
  githubConsentPath,
  type AgentGithubConsentStatus,
  type GithubConsentList,
  type GithubConsentView,
} from "../../src/agent-credential-consent"
import { githubBrokerPrefix, type GithubConnection } from "../../src/agent-github"
import { agentToolToken } from "../../src/agent-tool-token"
import { revokeAuthBinding } from "../../src/auth-session"
import { CREDENTIAL_CONSENT_SESSION_KEY, verifyCredentialConsentSession } from "../../src/credential-consent-session"
import type { Env } from "../../src/env"
import { conversationKey, type AgentRef } from "../../src/tenancy"
import { agentSettingsName } from "../../src/vault"
import { browser, browserRequest } from "./agent-switch"
import { client, fakeGithub } from "./agent-github-fixture"

const ORIGIN = "https://app.test"
const CONTROL = "synthetic-github-consent-control-token"
const TARGET = "example/project"
const TOKEN = "github_pat_" + "test".repeat(17)
const CONSENT_TOOL = "/api/agent/credential-consent"
const CREDENTIAL_USE_TOOL = "/api/agent/credential-use"

type Login = Parameters<typeof client>[1]
type Environment = (overrides?: Partial<Env>) => Env
type Client = Awaited<ReturnType<typeof client>>
type View = Awaited<ReturnType<ReturnType<typeof browser>["read"]>>

function agentOf(owner: Login): AgentRef {
  return { tenantID: owner.tenantID, agentID: owner.agentID }
}

function brokerStub(env: Env, owner: Login) {
  return env.SETTINGS.getByName(githubBrokerPrefix + agentSettingsName(agentOf(owner)))
}

async function storeControl(env: Env, key: string) {
  await runInDurableObject(env.CONVERSATION.getByName(key), async (instance, runtime) => {
    await runtime.storage.put("controlToken", CONTROL)
    const control = Reflect.get(instance, "controlPlane") as { token(): Promise<string> }
    await control.token()
  })
}

async function tool(env: Env, key: string, body: unknown, path = CONSENT_TOOL): Promise<Response> {
  return browserRequest(env, new Request(ORIGIN + path, {
    method: "POST",
    headers: {
      authorization: "Bearer " + agentToolToken(CONTROL),
      "x-aboiteau-conversation": key,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  }))
}

async function sendBrowserMessage(input: { env: Env; owner: Login; view: View; key: string; text?: string }) {
  const { env, owner, view, key, text = "hello" } = input
  return browserRequest(env, new Request(ORIGIN + "/api/conversations/" + encodeURIComponent(key) + "/messages", {
    method: "POST",
    headers: {
      cookie: owner.cookie, origin: ORIGIN, "x-csrf-token": view.csrfToken,
      "x-aboiteau-session-id": owner.sessionID, "x-aboiteau-agent-scope": view.agentScope,
      "content-type": "application/json", "cf-connecting-ip": "consent-" + crypto.randomUUID(),
    },
    body: JSON.stringify({ text }),
  }))
}

async function consensusFixture(environment: Environment, login: () => Promise<Login>, env: Env) {
  const owner = await login()
  const app = await client(env, owner)
  const github = fakeGithub()
  const saved = await (await app.connect()).json<GithubConnection>()
  expect(saved.inspectionApprovals).toBe(true)
  expect(saved.connection).toEqual({ login: "fixture", resource: TARGET })
  const key = conversationKey(agentOf(owner), "work-consent-" + crypto.randomUUID())
  await storeControl(env, key)
  const message = await sendBrowserMessage({ env, owner, view: app.view, key })
  expect(message.ok).toBe(true)
  return { owner, app, github, saved, key }
}

async function requestConsent(env: Env, key: string, resource = TARGET): Promise<string> {
  const response = await tool(env, key, {
    action: "request", ref: GITHUB_CONSENT_REFERENCE, operation: GITHUB_CONSENT_OPERATION, resource,
  })
  expect(response.status).toBe(200)
  const body = await response.json<AgentGithubConsentStatus>()
  expect(body.state).toBe("pending")
  return body.requestId
}

async function decide(app: Client, requestId: string, decision: "allow" | "deny" | "revoke"): Promise<GithubConsentView> {
  const response = await app.call(app.view, githubConsentDecisionPath, { requestId, decision })
  expect(response.status).toBe(200)
  return response.json<GithubConsentView>()
}

async function withPilot<T>(environment: Environment, run: (env: Env) => Promise<T>): Promise<T> {
  const row = platformEnv as unknown as Record<string, unknown>
  const prior = { flag: row.VAULT_GITHUB_CONSENT, secret: row.BETTER_AUTH_SECRET }
  const env = environment({ VAULT_GITHUB_CONSENT: "1" } as Partial<Env>)
  row.VAULT_GITHUB_CONSENT = "1"
  row.BETTER_AUTH_SECRET = env.BETTER_AUTH_SECRET
  try {
    return await run(env)
  } finally {
    if (prior.flag === undefined) delete row.VAULT_GITHUB_CONSENT
    else row.VAULT_GITHUB_CONSENT = prior.flag
    if (prior.secret === undefined) delete row.BETTER_AUTH_SECRET
    else row.BETTER_AUTH_SECRET = prior.secret
  }
}

async function abortDurable(stub: DurableObjectStub) {
  await expect(runInDurableObject(stub, (_instance, state) => state.abort())).rejects.toThrow(/abort/i)
}

async function mutateRecord(input: {
  env: Env
  owner: Login
  kind: "request" | "lease"
  requestId: string
  patch: Record<string, unknown>
}) {
  const { env, owner, kind, requestId, patch } = input
  const broker = brokerStub(env, owner)
  await runInDurableObject(broker, async (_instance, state) => {
    const entries = await state.storage.list()
    let changed = 0
    for (const [key, value] of entries) {
      let tuple: unknown
      try { tuple = JSON.parse(key) } catch { continue }
      if (!Array.isArray(tuple) || tuple[2] !== kind || !value || typeof value !== "object") continue
      const matches = kind === "request"
        ? tuple[3] === requestId
        : (value as Record<string, unknown>).requestId === requestId
      if (!matches) continue
      await state.storage.put(key, { ...(value as Record<string, unknown>), ...patch })
      changed++
    }
    expect(changed).toBeGreaterThan(0)
  })
}

async function storedToken(env: Env, owner: Login): Promise<string> {
  const broker = brokerStub(env, owner)
  return runInDurableObject(broker, async (_instance, state) => {
    const records = [...await state.storage.list()]
    return JSON.stringify(records)
  })
}

async function browserList(app: Client): Promise<GithubConsentList> {
  const response = await app.call(app.view, githubConsentPath)
  expect(response.status).toBe(200)
  expect(response.headers.get("cache-control")).toContain("no-store")
  return response.json<GithubConsentList>()
}

export function registerGithubConsentTests(environment: Environment, login: () => Promise<Login>) {
  describe("hosted GitHub credential consent", () => {
    afterEach(() => vi.unstubAllGlobals())

    it("stays off by default on browser, agent and generic credential routes", async () => {
      const env = environment({ VAULT_GITHUB_CONSENT: undefined } as Partial<Env>)
      const owner = await login()
      const app = await client(env, owner)
      const key = conversationKey(agentOf(owner), "work-consent-off-" + crypto.randomUUID())
      await storeControl(env, key)
      expect((await tool(env, key, { action: "discover" })).status).toBe(404)
      expect((await app.call(app.view, githubConsentPath)).status).toBe(404)
      expect((await app.call(app.view, githubConsentDecisionPath, { requestId: "req_off", decision: "allow" })).status).toBe(404)
      expect((await tool(env, key, { action: "request", ref: GITHUB_CONSENT_REFERENCE, operation: GITHUB_CONSENT_OPERATION, resource: TARGET })).status).toBe(404)
      const generic = await tool(env, key, { provider: "github", method: "GET", path: "/repos/example/project" }, CREDENTIAL_USE_TOOL)
      expect(generic.status).not.toBe(403)
      expect(await generic.text()).not.toContain("pilot_consent_required")
    })

    it("discovers only local GitHub scope through setup and expiry without authorizing a use", async () => {
      await withPilot(environment, async env => {
        const owner = await login()
        const app = await client(env, owner)
        const github = fakeGithub()
        const key = conversationKey(agentOf(owner), "work-discovery-" + crypto.randomUUID())
        await storeControl(env, key)
        expect((await tool(env, key, { action: "discover" })).status).toBe(403)
        expect((await sendBrowserMessage({ env, owner, view: app.view, key })).ok).toBe(true)
        async function discover(state: string, resource: string | null) {
          const before = await storedToken(env, owner)
          const calls = github.calls.length
          const reply = await tool(env, key, { action: "discover" })
          expect(reply.status).toBe(200)
          expect(reply.headers.get("cache-control")).toContain("no-store")
          expect(await reply.json()).toEqual({
            ref: GITHUB_CONSENT_REFERENCE, provider: "github", operation: GITHUB_CONSENT_OPERATION,
            state, resource, setupPath: "/settings/#github",
          })
          expect(await storedToken(env, owner)).toBe(before)
          expect(github.calls).toHaveLength(calls)
        }
        await discover("missing", null)
        const saved = await (await app.connect()).json<GithubConnection>()
        await discover("approval_required", TARGET)
        expect((await browserList(app)).items).toEqual([])
        await runInDurableObject(brokerStub(env, owner), (_instance, state) =>
          state.storage.put(GITHUB_CONSENT_METADATA_KEY, {
            revision: saved.revision, connection: { ...saved.connection, expiresAt: Date.now() - 1 },
          }))
        await discover("expired", TARGET)
        expect((await app.remove(saved.revision)).ok).toBe(true)
        await discover("missing", null)
      })
    })

    it("allows one inspected repository once, replays safely and exposes no raw credential", async () => {
      await withPilot(environment, async env => {
        const { owner, app, github, saved, key } = await consensusFixture(environment, login, env)
        const logs = vi.spyOn(console, "log").mockImplementation(() => {})
        try {
          const signed = await runInDurableObject(env.CONVERSATION.getByName(key), (_instance, state) =>
            state.storage.get<string>(CREDENTIAL_CONSENT_SESSION_KEY))
          const session = await verifyCredentialConsentSession(env.BETTER_AUTH_SECRET, signed)
          if (!session) throw new Error("missing browser session")
          const beforeRequest = github.calls.length
          const requestId = await requestConsent(env, key)
          expect(github.calls).toHaveLength(beforeRequest)
          const pending = await browserList(app)
          expect(pending.items).toHaveLength(1)
          expect(pending.items[0]).toMatchObject({
            requestId, actorId: owner.userID, decidedBy: null, operation: GITHUB_CONSENT_OPERATION,
            resource: TARGET, revision: saved.revision, state: "pending", leaseState: null, attemptState: null,
          })
          expect(JSON.stringify(pending)).not.toMatch(/github_pat_|connection\.github/)

          const approved = await decide(app, requestId, "allow")
          expect(approved.expiresAt).toBeLessThanOrEqual(session.expiresAt)
          expect(approved).toMatchObject({ state: "approved", leaseState: "active", decidedBy: owner.userID })
          expect(github.calls).toHaveLength(beforeRequest)

          const status = await tool(env, key, { action: "status", requestId })
          expect(status.status).toBe(200)
          expect(await status.json()).toMatchObject({ requestId, state: "approved", outcome: "approved" })

          const use = await tool(env, key, { action: "use", requestId, operationId: "op-allow" })
          expect(use.status).toBe(200)
          const useText = await use.text()
          expect(useText).not.toContain(TOKEN)
          const receipt = JSON.parse(useText) as { accessible: boolean; receiptId: string }
          expect(receipt.accessible).toBe(true)
          expect(receipt.receiptId).toBeTruthy()
          expect(github.calls).toHaveLength(beforeRequest + 1)

          const replay = await tool(env, key, { action: "use", requestId, operationId: "op-allow" })
          expect(replay.status).toBe(200)
          expect(await replay.json()).toEqual(receipt)
          expect(github.calls).toHaveLength(beforeRequest + 1)

          const second = await tool(env, key, { action: "use", requestId, operationId: "op-second" })
          expect(second.status).toBe(409)
          expect(second.headers.get("cache-control")).toContain("no-store")
          expect(github.calls).toHaveLength(beforeRequest + 1)

          const finished = await browserList(app)
          expect(finished.items[0]).toMatchObject({
            requestId, state: "approved", leaseState: "consumed", attemptState: "succeeded",
            receiptId: receipt.receiptId, decidedBy: owner.userID, unresolved: false,
          })
          expect(await storedToken(env, owner)).not.toContain(TOKEN)
          expect(JSON.stringify(logs.mock.calls)).not.toContain(TOKEN)
        } finally {
          logs.mockRestore()
        }
      })
    })

    it("fails closed on denial, revocation, expiry and tampered stored session with zero provider calls", async () => {
      await withPilot(environment, async env => {
        const { owner, app, github, key } = await consensusFixture(environment, login, env)
        const before = github.calls.length
        const other = conversationKey(agentOf(owner), "work-consent-" + crypto.randomUUID())
        await storeControl(env, other)
        const signed = await runInDurableObject(env.CONVERSATION.getByName(key), (_instance, state) =>
          state.storage.get<string>(CREDENTIAL_CONSENT_SESSION_KEY))
        if (!signed) throw new Error("missing browser binding")
        await runInDurableObject(env.CONVERSATION.getByName(other), (_instance, state) =>
          state.storage.put(CREDENTIAL_CONSENT_SESSION_KEY, signed))
        expect((await tool(env, other, {
          action: "request", ref: GITHUB_CONSENT_REFERENCE, operation: GITHUB_CONSENT_OPERATION, resource: TARGET,
        })).status).toBe(403)

        const deniedId = await requestConsent(env, key)
        const denied = await decide(app, deniedId, "deny")
        expect(denied).toMatchObject({ state: "denied", leaseState: null })
        expect((await tool(env, key, { action: "use", requestId: deniedId, operationId: "op-denied" })).status).toBe(403)
        expect((await app.call(app.view, githubConsentDecisionPath, { requestId: deniedId, decision: "allow" })).status).toBe(409)
        expect(github.calls).toHaveLength(before)

        const revokedId = await requestConsent(env, key)
        expect((await decide(app, revokedId, "allow")).leaseState).toBe("active")
        const revoked = await decide(app, revokedId, "revoke")
        expect(revoked).toMatchObject({ state: "approved", leaseState: "revoked" })
        expect((await tool(env, key, { action: "use", requestId: revokedId, operationId: "op-revoked" })).status).toBe(403)
        expect(github.calls).toHaveLength(before)

        const expiredPending = await requestConsent(env, key)
        await mutateRecord({ env, owner, kind: "request", requestId: expiredPending, patch: { expiresAt: Date.now() - 1 } })
        expect((await app.call(app.view, githubConsentDecisionPath, { requestId: expiredPending, decision: "allow" })).status).toBe(410)
        expect((await tool(env, key, { action: "use", requestId: expiredPending, operationId: "op-expired-pending" })).status).toBe(410)

        const expiredLease = await requestConsent(env, key)
        expect((await decide(app, expiredLease, "allow")).leaseState).toBe("active")
        await mutateRecord({ env, owner, kind: "lease", requestId: expiredLease, patch: { expiresAt: Date.now() - 1 } })
        expect((await tool(env, key, { action: "use", requestId: expiredLease, operationId: "op-expired-lease" })).status).toBe(410)
        expect(github.calls).toHaveLength(before)

        await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, state) => {
          const token = await state.storage.get<string>(CREDENTIAL_CONSENT_SESSION_KEY)
          if (!token) throw new Error("missing captured session")
          const [payload, signature] = token.split(".")
          const last = signature?.endsWith("a") ? "b" : "a"
          await state.storage.put(CREDENTIAL_CONSENT_SESSION_KEY, payload + "." + signature?.slice(0, -1) + last)
        })
        const tampered = await tool(env, key, {
          action: "request", ref: GITHUB_CONSENT_REFERENCE, operation: GITHUB_CONSENT_OPERATION, resource: TARGET,
        })
        expect(tampered.status).toBe(403)
        expect(github.calls).toHaveLength(before)
        expect(await storedToken(env, owner)).not.toContain(TOKEN)
      })
    })

    it("rejects stale connection revisions, revoked sessions and wrong-agent access before provider I/O", async () => {
      await withPilot(environment, async env => {
        const { owner, app, github, saved, key } = await consensusFixture(environment, login, env)
        const requestId = await requestConsent(env, key)
        expect((await decide(app, requestId, "allow")).leaseState).toBe("active")
        const pendingId = await requestConsent(env, key)
        const replacement = await app.connect(saved.revision)
        expect(replacement.status).toBe(200)
        const callsAfterReplace = github.calls.length
        expect((await tool(env, key, { action: "use", requestId, operationId: "op-stale" })).status).toBe(409)
        expect(github.calls).toHaveLength(callsAfterReplace)
        expect((await app.call(app.view, githubConsentDecisionPath, { requestId: pendingId, decision: "allow" })).status).toBe(409)

        const otherOwner = await login()
        const other = await client(env, otherOwner)
        const otherKey = conversationKey(agentOf(otherOwner), "work-consent-other-" + crypto.randomUUID())
        await storeControl(env, otherKey)
        const otherMessage = await sendBrowserMessage({ env, owner: otherOwner, view: other.view, key: otherKey })
        expect(otherMessage.ok).toBe(true)
        expect(JSON.stringify(await browserList(other))).not.toContain(requestId)
        expect((await tool(env, otherKey, { action: "status", requestId })).status).toBe(404)
        expect((await tool(env, otherKey, { action: "request", ref: GITHUB_CONSENT_REFERENCE, operation: GITHUB_CONSENT_OPERATION, resource: TARGET })).status).toBe(409)
        expect((await tool(env, key, { action: "request", ref: GITHUB_CONSENT_REFERENCE, operation: GITHUB_CONSENT_OPERATION, resource: "someone/else" })).status).toBe(409)
        expect(github.calls).toHaveLength(callsAfterReplace)

        await revokeAuthBinding(env, owner, owner.sessionID)
        expect((await tool(env, key, { action: "discover" })).status).toBe(403)
        const revokedId = await tool(env, key, { action: "request", ref: GITHUB_CONSENT_REFERENCE, operation: GITHUB_CONSENT_OPERATION, resource: TARGET })
        expect(revokedId.status).toBe(403)
        expect(github.calls).toHaveLength(callsAfterReplace)
      })
    })

    it("serializes concurrent duplicate uses to one dispatch and survives restart", async () => {
      await withPilot(environment, async env => {
        const { owner, app, github, key } = await consensusFixture(environment, login, env)
        const before = github.calls.length
        const requestId = await requestConsent(env, key)
        expect((await decide(app, requestId, "allow")).leaseState).toBe("active")
        await abortDurable(env.CONVERSATION.getByName(key))
        await abortDurable(brokerStub(env, owner))
        await storeControl(env, key)
        github.beforeReply = async () => { await new Promise(resolve => setTimeout(resolve, 25)) }
        const [first, second] = await Promise.all([
          tool(env, key, { action: "use", requestId, operationId: "op-concurrent" }),
          tool(env, key, { action: "use", requestId, operationId: "op-concurrent" }),
        ])
        const firstBody = await first.json<Record<string, unknown>>()
        const secondBody = await second.json<Record<string, unknown>>()
        expect([first.status, second.status].sort()).toEqual([200, 202])
        expect(firstBody.accessible ?? secondBody.accessible).toBe(true)
        expect(github.calls).toHaveLength(before + 1)
        const after = await browserList(app)
        expect(after.items[0]).toMatchObject({ requestId, attemptState: "succeeded", unresolved: false })
        expect(await storedToken(env, owner)).not.toContain(TOKEN)
      })
    })

    it("refuses generic GitHub credential use and denies invited administrators", async () => {
      await withPilot(environment, async env => {
        const { owner, app, github, key } = await consensusFixture(environment, login, env)
        const before = github.calls.length
        const generic = await tool(env, key, { provider: "github", method: "GET", path: "/repos/example/project" }, CREDENTIAL_USE_TOOL)
        expect(generic.status).toBe(403)
        expect(await generic.json()).toMatchObject({ code: "pilot_consent_required" })
        expect(github.calls).toHaveLength(before)

        const adminOwner = await login()
        const admin = await client(env, adminOwner)
        const team = await (await app.call(app.view, "/api/workspace/members")).json<{ revision: string }>()
        const invite = await app.call(app.view, "/api/workspace/invitations", {
          expectedRevision: team.revision, email: adminOwner.email, role: "admin",
        })
        const invitation = await invite.json<Record<string, string>>()
        expect((await admin.call(admin.view, "/api/workspace/accept", {
          workspaceID: invitation.workspaceID, invitationID: invitation.invitationID, token: invitation.token,
        })).status).toBe(200)
        expect((await admin.call(admin.view, "/api/session/agent", agentOf(owner))).status).toBe(200)
        const adminView: View = await browser(env, adminOwner).read()
        expect((await admin.call(adminView, githubConsentPath)).status).toBe(403)
        expect((await admin.call(adminView, githubConsentDecisionPath, { requestId: "req_admin", decision: "allow" })).status).toBe(403)
        const message = await sendBrowserMessage({ env, owner: adminOwner, view: adminView, key, text: "admin hello" })
        expect(message.ok).toBe(true)
        expect((await tool(env, key, { action: "discover" })).status).toBe(403)
        const denied = await tool(env, key, { action: "request", ref: GITHUB_CONSENT_REFERENCE, operation: GITHUB_CONSENT_OPERATION, resource: TARGET })
        expect(denied.status).toBe(403)
        expect(github.calls).toHaveLength(before)
        expect(TOKEN).toMatch(/^github_pat_/)
      })
    })
  })
}
