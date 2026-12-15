/** Live lifecycle seams over the deployed operator debug and lease APIs. */
import type { HttpClient, HttpResult } from "./http"
import { asRecord, at, booleanField, conversationPath, numberField, records, stringField, type SuiteContext } from "./runner"
import type { LifecycleSeams } from "./seams"

export interface DeployedLifecycleOptions {
  client: HttpClient
  operatorToken: string
  fixture: SuiteContext["fixture"]
  idleCloseMaxWaitMs?: number
  renewMaxWaitMs?: number
  pollMs?: number
}

function sleep(ms: number): Promise<void> { return new Promise(resolve => setTimeout(resolve, ms)) }

async function agentLease(client: HttpClient, operatorToken: string, tenantID: string, agentID: string): Promise<{ id?: string; expiresAt?: number }> {
  const leases: HttpResult = await client.get("/api/leases", { token: operatorToken })
  const active = records(at(leases.json, "active"))
  const found = active.find(item => stringField(item, "tenantID") === tenantID && stringField(item, "agentID") === agentID)
  return { id: stringField(found, "id"), expiresAt: numberField(found, "expiresAt") }
}

async function debugRunning(client: HttpClient, fixture: SuiteContext["fixture"], operatorToken: string, key: string): Promise<boolean | undefined> {
  const debug = await client.get(conversationPath(fixture, key, "debug"), { token: operatorToken })
  return booleanField(asRecord(debug.json), "containerRunning")
}

export function createDeployedLifecycle(options: DeployedLifecycleOptions): LifecycleSeams {
  const { client, operatorToken, fixture } = options
  const idleCloseMaxWaitMs = options.idleCloseMaxWaitMs ?? 120_000
  const renewFromEnv = Number(process.env.G1_LEASE_RENEW_MAX_WAIT_MS ?? "")
  const renewMaxWaitMs = options.renewMaxWaitMs ??
    (Number.isFinite(renewFromEnv) && renewFromEnv > 0 ? renewFromEnv : 420_000)
  const pollMs = options.pollMs ?? 2_000
  const tenantID = fixture.tenants.a.id
  return {
    async idleClose(key: string): Promise<void> {
      const startedAt = Date.now()
      for (;;) {
        const running = await debugRunning(client, fixture, operatorToken, key)
        const lease = await agentLease(client, operatorToken, tenantID, fixture.agents.a1.agentID)
        if (running === false && lease.id === undefined) return
        if (Date.now() - startedAt >= idleCloseMaxWaitMs) throw new Error("idle_close_timeout")
        await sleep(pollMs)
      }
    },
    async renewLease(key: string): Promise<void> {
      void key
      const before = await agentLease(client, operatorToken, tenantID, fixture.agents.a1.agentID)
      if (before.id === undefined || before.expiresAt === undefined) throw new Error("lease_renewal_no_active_lease")
      const startedAt = Date.now()
      for (;;) {
        const current = await agentLease(client, operatorToken, tenantID, fixture.agents.a1.agentID)
        if (current.id === before.id && current.expiresAt !== undefined && current.expiresAt > before.expiresAt) return
        if (Date.now() - startedAt >= renewMaxWaitMs) throw new Error("lease_renewal_timeout")
        await sleep(pollMs)
      }
    },
  }
}
