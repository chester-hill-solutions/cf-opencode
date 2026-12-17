import { planDailySchedule } from "../../src/automation-schedule"
import { verificationEmail, type EmailSender } from "../../src/email"
import { enforceRateLimit, RATE_LIMIT_MAX } from "../../src/rate-limit"
import { openStandaloneConversationStorage } from "../standalone-conversation-storage"
import { openStandaloneFetch, principalLimit } from "../standalone-fetch"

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

export async function serve(state: string) {
  const startup = await maintain(state)
  const host = await openStandaloneFetch({
    origin, bindings: [], settings: new Map(),
    trace: ({ requestID, status }) => console.log(JSON.stringify({ requestID, status })),
  })
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 8787, development: false, maxRequestBodySize: 4096,
    fetch(request) {
      if (request.headers.get("host") !== authority) return new Response(null, { status: 403 })
      return host.fetch(request)
    },
    error: () => new Response(null, { status: 503 }),
  })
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
    await host.close()
  }
  process.once("SIGTERM", stop)
  process.once("SIGINT", stop)
  console.log(JSON.stringify({ listening: authority, ...startup }))
}
