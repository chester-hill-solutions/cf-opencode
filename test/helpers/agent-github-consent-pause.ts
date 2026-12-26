import { env as platformEnv, runInDurableObject } from "cloudflare:test"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  GITHUB_CONSENT_OPERATION,
  GITHUB_CONSENT_REFERENCE,
  githubConsentDecisionPath,
} from "../../src/agent-credential-consent"
import { GITHUB_CONSENT_CONTAINMENT_KEY, GITHUB_CONSENT_PAUSED_CODE } from "../../src/github-consent-mode"
import type { Env } from "../../src/env"
import { agentSettingsName } from "../../src/vault"
import { client } from "./agent-github-fixture"
import {
  CREDENTIAL_USE_TOOL,
  TARGET,
  TOKEN,
  abortDurable,
  brokerStub,
  browserList,
  consensusFixture,
  consentRequestFromMessage,
  decide,
  registerConsentPlugin,
  requestConsent,
  storeControl,
  tool,
  withPilot,
  type Environment,
  type Login,
} from "./agent-github-consent"

export function registerGithubConsentPauseTests(environment: Environment, login: () => Promise<Login>) {
  describe("hosted GitHub credential consent pause and containment", () => {
    afterEach(() => {
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
    })

    it("pauses consented and generic GitHub use before provider or credential I/O while owner review and revoke stay available", async () => {
      await withPilot(environment, async env => {
        let requestEnv = env
        const { owner, app, github, key } = await consensusFixture(environment, login, env)
        const consent = await registerConsentPlugin({ key, requestEnv: () => requestEnv })
        const approvedRequest = await consent.tool.execute({ action: "request", repository: TARGET }, {})
        const approvedId = consentRequestFromMessage(approvedRequest.content)
        expect((await decide(app, approvedId, "allow")).leaseState).toBe("active")
        const pendingRequest = await consent.tool.execute({ action: "request", repository: TARGET }, {})
        const pendingId = consentRequestFromMessage(pendingRequest.content)
        const before = github.calls.length

        const row = platformEnv as unknown as Record<string, unknown>
        const paused = environment({ VAULT_GITHUB_CONSENT: "paused" } as Partial<Env>)
        row.VAULT_GITHUB_CONSENT = "paused"
        requestEnv = paused
        const pausedApp = await client(paused, owner)
        const saved = await pausedApp.saved()
        expect(saved.inspectionApprovals).toBe(true)
        expect(saved.inspectionPaused).toBe(true)

        // An already-running consented tool still posts to the Worker with its startup opt-in.
        for (const input of [
          { action: "use", requestId: approvedId },
          { action: "status", requestId: approvedId },
          { action: "request", repository: TARGET },
          { action: "discover" },
        ]) {
          const reply = await consent.tool.execute(input, {})
          expect(reply.content).toContain("failed (423)")
          expect(reply.content).toContain(GITHUB_CONSENT_PAUSED_CODE)
          expect(reply.content).not.toContain("succeeded")
        }
        expect(consent.external).toEqual([])

        for (const body of [
          { action: "discover" },
          { action: "request", ref: GITHUB_CONSENT_REFERENCE, operation: GITHUB_CONSENT_OPERATION, resource: TARGET },
          { action: "status", requestId: approvedId },
          { action: "use", requestId: approvedId, operationId: "op-paused" },
          { action: "release", requestId: approvedId },
        ]) {
          const response = await tool(paused, key, body)
          expect(response.status).toBe(423)
          expect(response.headers.get("cache-control")).toContain("no-store")
          expect(await response.json()).toMatchObject({ code: GITHUB_CONSENT_PAUSED_CODE })
        }

        const generic = await tool(paused, key, { provider: "github", method: "GET", path: "/repos/example/project" }, CREDENTIAL_USE_TOOL)
        expect(generic.status).toBe(423)
        expect(generic.headers.get("cache-control")).toContain("no-store")
        expect(await generic.json()).toMatchObject({ code: GITHUB_CONSENT_PAUSED_CODE })
        expect(github.calls).toHaveLength(before)

        const nonGithub = await tool(paused, key, { provider: "resend", method: "GET", path: "/emails" }, CREDENTIAL_USE_TOOL)
        expect(nonGithub.status).toBe(409)
        expect(await nonGithub.json()).toMatchObject({ error: "credential is not stored" })
        const settings = paused.SETTINGS.getByName(agentSettingsName(owner))
        const directGithub = await settings.fetch("https://settings/credentials/use", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ provider: "github", method: "GET", path: "/repos/example/project" }),
        })
        expect(directGithub.status).toBe(423)
        expect(await directGithub.json()).toMatchObject({ code: GITHUB_CONSENT_PAUSED_CODE })
        const directOther = await settings.fetch("https://settings/credentials/use", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ provider: "resend", method: "GET", path: "/emails" }),
        })
        expect(directOther.status).toBe(409)
        expect(github.calls).toHaveLength(before)

        const listed = await browserList(pausedApp)
        expect(listed.items.find(item => item.requestId === approvedId)).toMatchObject({ state: "approved", leaseState: "active" })
        expect(listed.items.find(item => item.requestId === pendingId)).toMatchObject({ state: "pending" })
        for (const decision of ["allow", "deny"] as const) {
          const response = await pausedApp.call(pausedApp.view, githubConsentDecisionPath, { requestId: pendingId, decision })
          expect(response.status).toBe(423)
          expect(await response.json()).toMatchObject({ code: GITHUB_CONSENT_PAUSED_CODE })
        }
        const unchanged = await browserList(pausedApp)
        expect(unchanged.items.find(item => item.requestId === pendingId)?.state).toBe("pending")
        expect(unchanged.items.find(item => item.requestId === approvedId)?.leaseState).toBe("active")
        expect(github.calls).toHaveLength(before)

        const cancelled = await pausedApp.call(pausedApp.view, githubConsentDecisionPath, { requestId: pendingId, decision: "revoke" })
        expect(cancelled.status).toBe(200)
        expect(await cancelled.json()).toMatchObject({ requestId: pendingId, state: "cancelled" })
        const revoked = await pausedApp.call(pausedApp.view, githubConsentDecisionPath, { requestId: approvedId, decision: "revoke" })
        expect(revoked.status).toBe(200)
        expect(await revoked.json()).toMatchObject({ requestId: approvedId, state: "approved", leaseState: "revoked" })
        expect(github.calls).toHaveLength(before)
        expect(consent.external).toEqual([])
        expect(JSON.stringify(await browserList(pausedApp))).not.toContain(TOKEN)
      })
    })

    it("invalidates old approvals across pause, restart and resume without blocking new approvals", async () => {
      await withPilot(environment, async env => {
        const { owner, app, github, key } = await consensusFixture(environment, login, env)
        const oldApproved = await requestConsent(env, key)
        expect((await decide(app, oldApproved, "allow")).leaseState).toBe("active")
        const oldPending = await requestConsent(env, key)
        const before = github.calls.length

        const row = platformEnv as unknown as Record<string, unknown>
        const paused = environment({ VAULT_GITHUB_CONSENT: "paused" } as Partial<Env>)
        row.VAULT_GITHUB_CONSENT = "paused"
        const pausedApp = await client(paused, owner)
        const pausedItems = (await browserList(pausedApp)).items
        expect(pausedItems.find(item => item.requestId === oldApproved)).toMatchObject({ state: "approved", leaseState: "active" })
        expect(pausedItems.find(item => item.requestId === oldPending)).toMatchObject({ state: "pending" })
        const pausedMarker = await runInDurableObject(brokerStub(paused, owner), (_instance, state) =>
          state.storage.get(GITHUB_CONSENT_CONTAINMENT_KEY))
        expect(pausedMarker).toEqual({ epoch: 1, paused: true })

        await abortDurable(env.CONVERSATION.getByName(key))
        await abortDurable(brokerStub(env, owner))
        const pausedAfterRestart = await client(paused, owner)
        expect((await browserList(pausedAfterRestart)).items).toHaveLength(2)
        expect(await runInDurableObject(brokerStub(paused, owner), (_instance, state) =>
          state.storage.get(GITHUB_CONSENT_CONTAINMENT_KEY))).toEqual({ epoch: 1, paused: true })
        const pausedUse = await tool(paused, key, { action: "use", requestId: oldApproved, operationId: "op-paused" })
        expect(pausedUse.status).toBe(423)
        expect(await pausedUse.json()).toMatchObject({ code: GITHUB_CONSENT_PAUSED_CODE })
        expect(github.calls).toHaveLength(before)

        const resumed = environment({ VAULT_GITHUB_CONSENT: "1" } as Partial<Env>)
        row.VAULT_GITHUB_CONSENT = "1"
        await abortDurable(env.CONVERSATION.getByName(key))
        await abortDurable(brokerStub(env, owner))
        await storeControl(resumed, key)
        const resumedApp = await client(resumed, owner)
        const resumedSaved = await resumedApp.saved()
        expect(resumedSaved.inspectionApprovals).toBe(true)
        expect(resumedSaved.inspectionPaused).toBeUndefined()

        const staleUse = await tool(resumed, key, { action: "use", requestId: oldApproved, operationId: "op-old-resumed" })
        expect(staleUse.status).toBe(409)
        expect(await staleUse.json()).toMatchObject({ code: "stale" })
        expect(await runInDurableObject(brokerStub(resumed, owner), (_instance, state) =>
          state.storage.get(GITHUB_CONSENT_CONTAINMENT_KEY))).toEqual({ epoch: 1, paused: false })
        expect(github.calls).toHaveLength(before)
        const staleAllow = await resumedApp.call(resumedApp.view, githubConsentDecisionPath, { requestId: oldPending, decision: "allow" })
        expect(staleAllow.status).toBe(409)
        expect(await staleAllow.json()).toMatchObject({ code: "stale" })
        expect(github.calls).toHaveLength(before)
        const afterResume = (await browserList(resumedApp)).items
        expect(afterResume.find(item => item.requestId === oldApproved)).toMatchObject({ leaseState: "active" })
        expect(afterResume.find(item => item.requestId === oldPending)).toMatchObject({ state: "pending" })

        const newRequest = await requestConsent(resumed, key)
        expect((await decide(resumedApp, newRequest, "allow")).leaseState).toBe("active")
        await abortDurable(env.CONVERSATION.getByName(key))
        await abortDurable(brokerStub(resumed, owner))
        await storeControl(resumed, key)
        const used = await tool(resumed, key, { action: "use", requestId: newRequest, operationId: "op-new-resumed" })
        expect(used.status).toBe(200)
        const receipt = await used.json<{ accessible: boolean; receiptId: string }>()
        expect(receipt.accessible).toBe(true)
        expect(receipt.receiptId).toBeTruthy()
        expect(github.calls).toHaveLength(before + 1)
      })
    })
  })
}
