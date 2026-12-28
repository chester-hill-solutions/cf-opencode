import { captureUsage, observationEnvironment, observationFixture, type ObservationMode } from "./observation-fixture"
import { importLegacySettingsMemory, standaloneMemory } from "../standalone-memory"
import { acquireStateLock, lockHolderAlive } from "../standalone-state-lock"
import { resolve } from "node:path"
import { planDailySchedule } from "../../src/automation-schedule"
import { verificationEmail, type EmailSender } from "../../src/email"
import type { RequestTrace } from "../../src/fetch-router"
import type { makeClient } from "../../src/opencode"
import { enforceRateLimit, RATE_LIMIT_MAX } from "../../src/rate-limit"
import { agentSettingsName, type SettingsHandle } from "../../src/vault"
import { openStandaloneConversationStorage } from "../standalone-conversation-storage"
import { openStandaloneHostStorage } from "../standalone-host-storage"
import { openStandaloneFetch, principalLimit } from "../standalone-fetch"
import { sseHeartbeatIntervalMs } from "../standalone-fetch-host"
import {
  fixtureAgent, fixtureConversationKey, fixtureEnvironment, fixtureLocalName, readFixtureProfile, type FixtureProfile,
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
  return serveListener(host, hostname, port, address)
}

function serveListener(host: Pick<Awaited<ReturnType<typeof openStandaloneFetch>>, "fetch">, hostname: string, port: number, address?: string) {
  return Bun.serve({
    hostname, port, development: false, maxRequestBodySize: 4096, idleTimeout: listenerIdleTimeoutSeconds,
    fetch(request, server) {
      if (request.headers.get("host") !== (address ?? `${hostname}:${server.port}`)) return new Response(null, { status: 403 })
      return host.fetch(request)
    },
    error: () => new Response(null, { status: 503 }),
  })
}

/** A separate disposable instance of the unconfigured install health host. */
export async function disposableHealthListener(activity: () => void) {
  let host: Awaited<ReturnType<typeof openStandaloneFetch>> | undefined
  const server = serveListener({ async fetch(request) {
    activity()
    return host ? host.fetch(request) : new Response(null, { status: 503 })
  } }, "127.0.0.1", 0)
  try {
    host = await openStandaloneFetch({ origin: server.url.origin, bindings: [], settings: new Map() })
    const owned = host
    return {
      origin: server.url.origin,
      busy: () => server.pendingRequests !== 0,
      async stop() {
        await server.stop(false)
        await owned.close()
      },
    }
  } catch (error) {
    await server.stop(false)
    throw error
  }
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

async function fixtureSession(directory: string, ledger: Awaited<ReturnType<typeof openStandaloneHostStorage>>, mode?: ObservationMode) {
  return {
    stateDirectory: directory,
    workspaceDirectory: directory,
    observation: {
      client: mode ? await observationFixture(ledger.conversation(fixtureConversationKey()), mode) : fixtureObservationClient,
      verifyWorkspace: async () => true,
    },
    openCode: {
      async createSession() { return { id: "ses_rehearsal" } },
      async getSession(id: string) { return { id } },
      async context() { return [] },
      async prompt(sessionID: string, _text: string, { id }: { id: string }) {
        // Count mock deliveries across process exits without storing prompt text.
        await ledger.conversation(fixtureConversationKey()).transaction(async tx => {
          const prior = await tx.get<{ count: number }>("fixture:prompt")
          await tx.put("fixture:prompt", { count: (prior?.count ?? 0) + 1, sessionID, id })
        })
        return { accepted: true }
      },
    },
    async beforeDispatch() {},
    recovery: {
      active: () => false, pumping: () => false,
      pendingUpgrade: async () => false, providerRepairPending: async () => false,
      workspacePending: async () => false, upgradePending: async () => false,
    },
  }
}

export interface FixtureHostOptions {
  observationMode?: ObservationMode | undefined
  trace?(entry: RequestTrace): void
  address?: string
  /** Serialized legacy Settings key; accepted only by the trusted disposable fixture host. */
  legacyMemory?: string
}

/** Rehearsal-only synthetic binding inside the private state root. Never used for a real identity or provider. */
export async function openFixtureHost(state: string, profile: FixtureProfile, options: FixtureHostOptions = {}) {
  const { trace, address = authority } = options
  const directory = resolve(state)
  const name = agentSettingsName(fixtureAgent)
  const ledger = await openStandaloneHostStorage(directory)
  if (options.legacyMemory !== undefined) {
    try { await importLegacySettingsMemory(ledger, fixtureAgent, options.legacyMemory) }
    catch (error) { await ledger.close(); throw error }
  }
  const mode = options.observationMode
  const handle = ledger.settings(name)
  const settings = new Map<string, SettingsHandle>([[name, mode ? captureUsage(handle, ledger.conversation(fixtureConversationKey()), mode) : handle]])
  let host: Awaited<ReturnType<typeof openStandaloneFetch>>
  try {
    host = await openStandaloneFetch({
      origin: `http://${address}`, trace, settings,
      bindings: [{
        agent: fixtureAgent, localName: fixtureLocalName,
        developerToken: profile.developerToken, readerToken: profile.readerToken,
        session: { ...await fixtureSession(directory, ledger, mode), hostStorage: ledger },
      }],
    })
  } catch (error) {
    await ledger.close().catch(() => {})
    throw error
  }
  return {
    ...host,
    // Trusted cold commands share Settings. No HTTP route or audience inference.
    memory: standaloneMemory(ledger, fixtureAgent),
    async close() {
      try { await host.close() } finally { await ledger.close() }
    },
  }
}

export { lockHolderAlive }

export function acquireInstanceLock(state: string) {
  return acquireStateLock(state, "serve.lock")
}

function observationMode(): ObservationMode | undefined {
  const mode = process.env[observationEnvironment]
  if (mode === undefined || mode === "pending" || mode === "lose-ack" || mode === "terminal") return mode
  throw new Error("Unknown synthetic observation")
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
      ? await openFixtureHost(state, await readFixtureProfile(state), { trace, observationMode: observationMode() })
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
