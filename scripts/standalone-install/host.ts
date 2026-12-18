import { randomUUID } from "node:crypto"
import { link, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { planDailySchedule } from "../../src/automation-schedule"
import { verificationEmail, type EmailSender } from "../../src/email"
import type { RequestTrace } from "../../src/fetch-router"
import type { makeClient } from "../../src/opencode"
import { enforceRateLimit, RATE_LIMIT_MAX } from "../../src/rate-limit"
import { handleSettingsAccountingRequest } from "../../src/settings-usage-ledger"
import { agentSettingsName, type SettingsHandle } from "../../src/vault"
import { openStandaloneConversationStorage } from "../standalone-conversation-storage"
import { openStandaloneFetch, principalLimit } from "../standalone-fetch"
import { sseHeartbeatIntervalMs } from "../standalone-fetch-host"
import {
  fixtureAgent, fixtureEnvironment, fixtureLocalName, readFixtureProfile, type FixtureProfile,
} from "./fixture"

const authority = "127.0.0.1:8787"
const origin = `http://${authority}`
const rule = {
  schemaVersion: 1, ruleID: "install-maintenance", revision: 1, effectiveAt: 0,
  task: "Expire the previous health sample", enabled: true, localTime: "00:00",
  timeZone: "UTC", missedRunPolicy: "catch-up-once",
}

export async function maintain(state: string, now = Date.now()) {
  const db = await openStandaloneConversationStorage(state, "install-health")
  try {
    return await db.transaction(async tx => {
      const processedThrough = await tx.get<string>("cursor")
      const { due } = planDailySchedule(rule, { now, processedThrough })
      if (due) {
        await tx.delete("sample")
        await tx.put("cursor", due.localDate)
      }
      await tx.put("sample", now)
      return { recovered: processedThrough !== undefined, maintenance: due?.disposition ?? "current" }
    })
  } finally {
    await db.close()
  }
}

// Exercise only the local admission and mail seams, never create a user or send externally.
export async function syntheticSignup(sender: EmailSender) {
  const allow = principalLimit()
  const limiter = { limit: async () => ({ success: allow() }) }
  const request = new Request(origin + "/api/auth/sign-up/email", { method: "POST" })
  for (let i = 0; i <= RATE_LIMIT_MAX; i++) {
    const denied = await enforceRateLimit(limiter, request, "signup")
    if (denied) {
      if (i === RATE_LIMIT_MAX && denied.status === 429) return denied.status
      break
    }
    await sender.send(verificationEmail({ APP_ORIGIN: origin }, {
      to: "fixture@example.invalid", token: crypto.randomUUID(),
    }))
  }
  throw new Error("Synthetic limit check failed")
}

export async function checkHost(state: string) {
  const host = await openStandaloneFetch({ origin, bindings: [], settings: new Map() })
  try {
    const health = await host.fetch(new Request(origin + "/health"))
    if (health.status !== 200 || await health.text() !== "ok") throw new Error("Health check failed")
    const syntheticLimit = await syntheticSignup({ async send() {} })
    return { health: health.status, syntheticLimit, ...await maintain(state) }
  } finally {
    await host.close()
  }
}

/** Four heartbeat intervals leave room for scheduling jitter without closing an idle stream. */
export const listenerIdleTimeoutSeconds = Math.ceil(sseHeartbeatIntervalMs / 1000) * 4

/** Exact authority only. Rejects foreign Host headers before the private Fetch adapter sees the request. */
export function listen(host: Pick<Awaited<ReturnType<typeof openStandaloneFetch>>, "fetch">, address = authority) {
  const separator = address.lastIndexOf(":")
  const hostname = address.slice(0, separator)
  const port = Number(address.slice(separator + 1))
  if (!hostname || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid listener address")
  return Bun.serve({
    hostname, port, development: false, maxRequestBodySize: 4096, idleTimeout: listenerIdleTimeoutSeconds,
    fetch(request) {
      if (request.headers.get("host") !== address) return new Response(null, { status: 403 })
      return host.fetch(request)
    },
    error: () => new Response(null, { status: 503 }),
  })
}

/** Deterministic idle observation for the synthetic binding: keeps an accepted turn unresolved. */
function fixtureObservationClient() {
  const client = {
    session: {
      async context() { return [] },
      async list() { return { data: [] } },
      async get({ sessionID }: { sessionID: string }) { return { id: sessionID } },
    },
    permission: { async list() { return [] } },
    experimental: { session: { async *log() { yield { type: "log.synced" } } } },
  }
  return client as unknown as ReturnType<typeof makeClient>
}

function fixtureSession(directory: string) {
  return {
    stateDirectory: directory,
    workspaceDirectory: directory,
    observation: {
      client: fixtureObservationClient,
      verifyWorkspace: async () => true,
    },
    openCode: {
      async createSession() { return { id: "ses_rehearsal" } },
      async getSession(id: string) { return { id } },
      async context() { return [] },
      async prompt() { return { accepted: true } },
    },
    async beforeDispatch() {},
    recovery: {
      active: () => false, pumping: () => false,
      pendingUpgrade: async () => false, providerRepairPending: async () => false,
      workspacePending: async () => false, upgradePending: async () => false,
    },
  }
}

export interface FixtureHostOptions { trace?(entry: RequestTrace): void; address?: string }

/** Rehearsal-only synthetic binding inside the private state root. Never used for a real identity or provider. */
export async function openFixtureHost(state: string, profile: FixtureProfile, options: FixtureHostOptions = {}) {
  const { trace, address = authority } = options
  const directory = resolve(state)
  const name = agentSettingsName(fixtureAgent)
  const ledger = await openStandaloneConversationStorage(directory, name)
  const settings = new Map<string, SettingsHandle>([[name, {
    async fetch(url, init) {
      return await handleSettingsAccountingRequest(new Request(String(url), init), {
        transaction: run => ledger.transaction(tx => run({ ...tx, async delete(key) { await tx.delete(key) } })),
      }, {}) ?? new Response(null, { status: 404 })
    },
  }]])
  let host: Awaited<ReturnType<typeof openStandaloneFetch>>
  try {
    host = await openStandaloneFetch({
      origin: `http://${address}`, trace, settings,
      bindings: [{
        agent: fixtureAgent, localName: fixtureLocalName,
        developerToken: profile.developerToken, readerToken: profile.readerToken,
        session: fixtureSession(directory),
      }],
    })
  } catch (error) {
    await ledger.close().catch(() => {})
    throw error
  }
  return {
    ...host,
    async close() {
      try { await host.close() } finally { await ledger.close() }
    },
  }
}

export function lockHolderAlive(pid: number) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false
  try { process.kill(pid, 0); return true } catch (probe) { return (probe as { code?: string }).code === "EPERM" }
}

// Move a dead-owner lock aside, then verify the moved bytes are the lock we
// tested. If a fresh owner published in between, restore its lock and refuse.
async function reclaimStaleLock(state: string, path: string, observed: string) {
  const quarantine = join(state, "serve.lock.stale-" + randomUUID())
  try { await rename(path, quarantine) }
  catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return true
    throw error
  }
  const moved = await readFile(quarantine, "utf8").catch(() => undefined)
  if (moved !== observed) {
    // Never delete a displaced live owner's lock: restore it if the path is
    // free, otherwise preserve the quarantine file for operator inspection.
    try { await link(quarantine, path) }
    catch { throw new Error("Service instance lock changed during reclaim") }
    await unlink(quarantine).catch(() => undefined)
    return false
  }
  await unlink(quarantine).catch(() => undefined)
  return true
}

async function readExistingLock(path: string) {
  try { return await readFile(path, "utf8") }
  catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return undefined
    throw new Error("Service instance lock is busy or unreadable")
  }
}

// Publish the complete token atomically with link(2); a concurrent reader
// never observes an empty or partial lock file.
async function publishLockToken(state: string, path: string, token: string) {
  const temporary = join(state, "serve.lock.tmp-" + randomUUID())
  try {
    await writeFile(temporary, token, { flag: "wx", mode: 0o600 })
    await link(temporary, path)
    return true
  } catch (error) {
    if ((error as { code?: string }).code === "EEXIST") return false
    throw error
  } finally { await unlink(temporary).catch(() => undefined) }
}

export async function acquireInstanceLock(state: string) {
  const path = join(state, "serve.lock")
  const token = process.pid + " " + randomUUID() + "\n"
  for (let attempt = 0; attempt < 4; attempt++) {
    const existing = await readExistingLock(path)
    if (existing === undefined) {
      // Publish only when the lock is absent or after stale reclaim, so a
      // duplicate holding against a live lock writes nothing to the state dir.
      if (await publishLockToken(state, path, token)) {
        return {
          async release() {
            if (await readFile(path, "utf8").catch(() => undefined) === token) await unlink(path).catch(() => undefined)
          },
        }
      }
      continue
    }
    const parsed = /^(\d+) [0-9a-f-]{36}\n$/.exec(existing)
    if (!parsed) throw new Error("Service instance lock is busy or unreadable")
    if (lockHolderAlive(Number(parsed[1]))) throw new Error("Another instance owns this state directory")
    if (!await reclaimStaleLock(state, path, existing)) throw new Error("Service instance lock changed during reclaim")
  }
  throw new Error("Could not acquire the service instance lock")
}

export async function serve(state: string) {
  const trace = ({ requestID, status }: RequestTrace) => console.log(JSON.stringify({ requestID, status }))
  const fixture = process.env[fixtureEnvironment] === "1"
  // One owner per state directory, independent of platform socket semantics.
  const lock = await acquireInstanceLock(state)
  let host: Awaited<ReturnType<typeof openStandaloneFetch>> | undefined
  // Claim the single loopback listener before opening storage or running
  // maintenance, so a duplicate instance exits without touching live state.
  let server: ReturnType<typeof listen>
  try {
    server = listen({ async fetch(request) {
      return host ? host.fetch(request) : new Response(null, { status: 503 })
    } })
  } catch (error) { await lock.release(); throw error }
  let startup: Awaited<ReturnType<typeof maintain>>
  try {
    host = fixture
      ? await openFixtureHost(state, await readFixtureProfile(state), { trace })
      : await openStandaloneFetch({ origin, bindings: [], settings: new Map(), trace })
    startup = await maintain(state)
  } catch (error) {
    await server.stop(true)
    await host?.close().catch(() => undefined)
    await lock.release()
    throw error
  }
  const activeHost = host
  let pending: Promise<unknown> | undefined
  const timer = setInterval(() => {
    pending ??= maintain(state).catch(() => {
      console.error("Maintenance failed")
      process.exitCode = 1
      void stop()
    }).finally(() => { pending = undefined })
  }, 60_000)
  async function stop() {
    clearInterval(timer)
    await server.stop(true)
    await pending
    await activeHost.close()
    await lock.release()
  }
  let stopping: Promise<void> | undefined
  const shutdown = () => {
    stopping ??= stop()
    void stopping.then(() => process.exit(0), () => process.exit(1))
  }
  process.once("SIGTERM", shutdown)
  process.once("SIGINT", shutdown)
  console.log(JSON.stringify({ listening: authority, ...startup, fixture }))
}
