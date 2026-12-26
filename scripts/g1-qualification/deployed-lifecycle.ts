/** Live lifecycle seams over the deployed operator debug and lease APIs. */
import type { HttpClient, HttpResult } from "./http"
import { all, asRecord, at, booleanField, conversationPath, numberField, records, stringField, type SuiteContext } from "./runner"
import type {
  LifecycleCheckpointRemoval, LifecycleSeams, LifecycleTurnInput, LifecycleTurnReceipt,
} from "./seams"
import { CfCliR2Mutation, type CfStorageCommand } from "./deployed-lifecycle-storage"
import { safeLifecycleToken, safeResponseDiagnostic } from "./lifecycle-mutation"

export interface DeployedLifecycleOptions {
  client: HttpClient
  operatorToken: string
  fixture: SuiteContext["fixture"]
  idleCloseMaxWaitMs?: number
  renewMaxWaitMs?: number
  settleMaxWaitMs?: number
  pollMs?: number
  r2Bucket?: string
  cfStorage?: CfStorageCommand
}

function sleep(ms: number): Promise<void> { return new Promise(resolve => setTimeout(resolve, ms)) }

function keyAgent(key: string, fixture: SuiteContext["fixture"]): { tenantID: string; agentID: string } {
  const match = /^tenant:([^:]+):agent:([^:]+):/.exec(key)
  return {
    tenantID: match?.[1] ?? fixture.tenants.a.id,
    agentID: match?.[2] ?? fixture.agents.a1.agentID,
  }
}

interface LeaseIdentity {
  conversationID?: string
  tenantID: string
  agentID: string
}

async function leaseIdentity(
  client: HttpClient, operatorToken: string, fixture: SuiteContext["fixture"], key: string,
): Promise<LeaseIdentity> {
  const recovery = await client.get(conversationPath(fixture, key, "recovery"), { token: operatorToken })
  return {
    conversationID: stringField(asRecord(recovery.json), "conversationID"),
    ...keyAgent(key, fixture),
  }
}

async function leaseFromList(
  client: HttpClient, operatorToken: string, identity: LeaseIdentity,
): Promise<{ id?: string; expiresAt?: number }> {
  const leases: HttpResult = await client.get("/api/leases", { token: operatorToken })
  const active = records(at(leases.json, "active"))
  const exact = identity.conversationID === undefined ? undefined
    : active.find(item => stringField(item, "id") === identity.conversationID)
  const found = exact ?? active.find(item => all(
    stringField(item, "tenantID") === identity.tenantID, stringField(item, "agentID") === identity.agentID,
  ))
  return { id: stringField(found, "id"), expiresAt: numberField(found, "expiresAt") }
}

async function debugRunning(
  client: HttpClient, fixture: SuiteContext["fixture"], operatorToken: string, key: string,
): Promise<boolean | undefined> {
  const debug = await client.get(conversationPath(fixture, key, "debug"), { token: operatorToken })
  return booleanField(asRecord(debug.json), "containerRunning")
}

interface SettleDeps {
  client: HttpClient
  fixture: SuiteContext["fixture"]
  maxWaitMs: number
  pollMs: number
}

interface SettleObservation {
  done: boolean
  receipt: Omit<LifecycleTurnReceipt, "status">
}

function terminalState(state: string | undefined): boolean {
  return all(["completed", "failed", "cancelled", "unknown"].includes(state ?? ""))
}

function settledObservation(turn: HttpResult, list: HttpResult): SettleObservation {
  const view = asRecord(at(turn.json, "turn"))
  const listing = asRecord(list.json)
  const state = stringField(view, "state")
  const phase = stringField(listing, "phase")
  const active = stringField(listing, "activeTurnID")
  const queueDepth = numberField(listing, "queueDepth") ?? 0
  const sessionID = stringField(listing, "sessionID") ?? stringField(view, "sessionID")
  const reason = safeLifecycleToken(stringField(view, "admissionFailure")) ??
    safeLifecycleToken(stringField(view, "failureReason"))
  const done = all(terminalState(state), phase === "idle", active === undefined, queueDepth === 0)
  return {
    done,
    receipt: {
      ...(stringField(view, "id") ? { turnID: stringField(view, "id") } : {}),
      ...(sessionID ? { sessionID } : {}),
      ...(state ? { state } : {}),
      ...(reason ? { reason } : {}),
    },
  }
}

async function waitSettledTurn(deps: SettleDeps, key: string, token: string, start: LifecycleTurnReceipt): Promise<LifecycleTurnReceipt> {
  const turnID = start.turnID
  if (!turnID) return start
  const startedAt = Date.now()
  for (;;) {
    const [turn, list] = await Promise.all([
      deps.client.get(conversationPath(deps.fixture, key, `turns/${encodeURIComponent(turnID)}`), { token }),
      deps.client.get(conversationPath(deps.fixture, key, "turns"), { token }),
    ])
    const observation = settledObservation(turn, list)
    if (observation.done) {
      const receipt = { ...start, ...observation.receipt, status: start.status }
      if (observation.receipt.state === "completed") return receipt
      const state = safeLifecycleToken(observation.receipt.state) ?? "failed"
      return { ...receipt, code: state === "failed" ? "turn_failed" : `turn_${state}` }
    }
    if (Date.now() - startedAt >= deps.maxWaitMs) {
      return {
        ...start, ...observation.receipt, status: start.status,
        code: "turn_settle_timeout", reason: "timeout",
      }
    }
    await sleep(deps.pollMs)
  }
}

async function settleIdleTurn(
  deps: SettleDeps, key: string, input: LifecycleTurnInput,
): Promise<LifecycleTurnReceipt> {
  // Use the staging-configured default model (preflight pins it to the #642
  // zero-inference synthetic fixture) so no external or paid provider is called
  // and the normal immediate-admission path matches G1-C parity coverage.
  const post = await deps.client.post(conversationPath(deps.fixture, key, "messages"), {
    text: input.text, delivery: "queue", idempotencyKey: input.idempotencyKey,
  }, { token: input.token })
  const turn = asRecord(at(post.json, "turn"))
  const turnID = stringField(turn, "id")
  if ((post.status !== 200 && post.status !== 202) || !turnID) {
    const diagnostic = safeResponseDiagnostic(post, "turn_start")
    return {
      status: post.status, ...(turnID ? { turnID } : {}),
      code: post.code ?? diagnostic.code, reason: diagnostic.reason,
    }
  }
  const start: LifecycleTurnReceipt = { status: post.status, turnID }
  return waitSettledTurn(deps, key, input.token, start)
}

interface CheckpointRemovalDeps {
  client: HttpClient
  operatorToken: string
  fixture: SuiteContext["fixture"]
  r2Bucket?: string
  cfStorage?: CfStorageCommand
}

async function removeCheckpointArchives(
  deps: CheckpointRemovalDeps, key: string,
): Promise<LifecycleCheckpointRemoval> {
  const recovery = await deps.client.get(conversationPath(deps.fixture, key, "recovery"), { token: deps.operatorToken })
  const conversationID = stringField(asRecord(recovery.json), "conversationID")
  if (!conversationID) return { removed: 0, code: recovery.code ?? "recovery_unavailable" }
  const bucket = deps.r2Bucket ?? process.env.G1_STAGING_R2_BUCKET?.trim()
  if (!bucket) return { removed: 0, conversationID, code: "r2_bucket_unavailable" }
  try {
    const r2 = new CfCliR2Mutation(bucket, deps.cfStorage)
    const keys = await r2.list(`workspaces/${conversationID}/`)
    if (keys.length === 0) return { removed: 0, conversationID, code: "checkpoint_archive_absent" }
    return { removed: await r2.remove(keys), conversationID }
  } catch {
    return { removed: 0, conversationID, code: "r2_command_failed" }
  }
}

function positiveEnvMs(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? "")
  return Number.isFinite(value) && value > 0 ? value : fallback
}

export function createDeployedLifecycle(options: DeployedLifecycleOptions): LifecycleSeams {
  const { client, operatorToken, fixture } = options
  const idleCloseMaxWaitMs = options.idleCloseMaxWaitMs ?? 120_000
  const renewMaxWaitMs = options.renewMaxWaitMs ??
    positiveEnvMs("G1_LEASE_RENEW_MAX_WAIT_MS", 420_000)
  const settleMaxWaitMs = options.settleMaxWaitMs ??
    positiveEnvMs("G1_TURN_SETTLE_MAX_WAIT_MS", 180_000)
  const pollMs = options.pollMs ?? 2_000
  const settleDeps: SettleDeps = { client, fixture, maxWaitMs: settleMaxWaitMs, pollMs }
  const removalDeps: CheckpointRemovalDeps = {
    client, operatorToken, fixture,
    ...(options.r2Bucket ? { r2Bucket: options.r2Bucket } : {}),
    ...(options.cfStorage ? { cfStorage: options.cfStorage } : {}),
  }
  return {
    async idleClose(key: string): Promise<void> {
      const identity = await leaseIdentity(client, operatorToken, fixture, key)
      const startedAt = Date.now()
      for (;;) {
        const running = await debugRunning(client, fixture, operatorToken, key)
        const lease = await leaseFromList(client, operatorToken, identity)
        if (running === false && lease.id === undefined) return
        if (Date.now() - startedAt >= idleCloseMaxWaitMs) throw new Error("idle_close_timeout")
        await sleep(pollMs)
      }
    },
    async renewLease(key: string): Promise<void> {
      const identity = await leaseIdentity(client, operatorToken, fixture, key)
      const before = await leaseFromList(client, operatorToken, identity)
      if (before.id === undefined || before.expiresAt === undefined) throw new Error("lease_renewal_no_active_lease")
      const startedAt = Date.now()
      for (;;) {
        const current = await leaseFromList(client, operatorToken, identity)
        if (current.id === before.id && current.expiresAt !== undefined && current.expiresAt > before.expiresAt) return
        if (Date.now() - startedAt >= renewMaxWaitMs) throw new Error("lease_renewal_timeout")
        await sleep(pollMs)
      }
    },
    async settleIdleTurn(key: string, input: LifecycleTurnInput): Promise<LifecycleTurnReceipt> {
      return settleIdleTurn(settleDeps, key, input)
    },
    async removeCheckpointArchives(key: string): Promise<LifecycleCheckpointRemoval> {
      return removeCheckpointArchives(removalDeps, key)
    },
  }
}
