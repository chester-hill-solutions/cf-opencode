import { env } from "cloudflare:test"
import { expect, it } from "vitest"
// @ts-expect-error SQL text asset applied by the test harness
import authMigration from "../migrations/0002_auth_identity.sql?raw"
// @ts-expect-error SQL text asset applied by the test harness
import transferMigration from "../migrations/0003_work_run_transfers.sql?raw"
import type { Env } from "../src/env"
import { suffixLabel, workerReadiness, workerRoutesBackend } from "../src/blood/api-worker-routes"
import worker from "../src/index"
import { applyMigration } from "./helpers/tenancy-schema"

const secret = "readiness-fixture-signing-key-0123456789"

function check(overrides: Partial<Env> = {}, path = "/api/health") {
  const request = new Request("https://app.test" + path, { headers: { authorization: "Bearer test-token" } })
  const bindings = { ...env, TENANCY_MODE: "strict", BETTER_AUTH_SECRET: secret, ...overrides } as unknown as Env
  return worker.fetch(request, bindings, { waitUntil() {} } as unknown as ExecutionContext)
}

it("reports account readiness only after both identity and transfer migrations", async () => {
  const database = env.TENANCY as unknown as D1Database
  expect((await check()).status).toBe(503)
  await applyMigration(database, authMigration)
  expect((await check()).status).toBe(503)
  await applyMigration(database, transferMigration)
  const healthy = await check()
  expect(healthy.status).toBe(200)
  expect(healthy.headers.get("cache-control")).toBe("no-store")
  expect(await healthy.json()).toMatchObject({ ok: true, checks: { identity: { ok: true } } })
  expect((await check({ EMAIL: undefined })).status).toBe(503)
  expect((await check({ SIGNUP_ENABLED: "false", BETTER_AUTH_SECRET: undefined })).status).toBe(503)
  expect((await check({ SIGNUP_ENABLED: "false" })).status).toBe(200)
})

it("keeps liveness independent of missing or unavailable D1 without leaking errors", async () => {
  for (const TENANCY of [undefined, { prepare() { throw new Error(secret) } }]) {
    expect((await check({ TENANCY }, "/health")).status).toBe(200)
    const response = await check({ TENANCY })
    expect(response.status).toBe(503)
    const body = await response.json()
    expect(body).toMatchObject({ ok: false, checks: { identity: { ok: false } } })
    expect(JSON.stringify(body)).not.toContain(secret)
  }
})

it("keeps routing-only and legacy deployments independent of the account tables", async () => {
  const routing = { SIGNUP_ENABLED: undefined, BETTER_AUTH_SECRET: undefined }
  expect((await check(routing)).status).toBe(200)
  expect((await check({ ...routing, TENANCY: undefined })).status).toBe(503)
  expect((await check({ ...routing, TENANCY: undefined, TENANCY_MODE: "legacy" })).status).toBe(200)
})

it("keeps GitHub optional and redacts checkpoint errors in the ordered health report", async () => {
  const legacy: Partial<Env> = { SIGNUP_ENABLED: undefined, BETTER_AUTH_SECRET: undefined, TENANCY_MODE: "legacy",
    GITHUB_CLIENT_ID: undefined, GITHUB_CLIENT_SECRET: undefined }
  const healthy = await check(legacy)
  expect(healthy.status).toBe(200)
  const checks = (await healthy.json<{ checks: Record<string, unknown> }>()).checks
  expect(Object.keys(checks)).toEqual(["apiToken", "vault", "github", "checkpoints", "settings", "identity"])
  expect(checks.github).toEqual({ ok: false, detail: "GitHub OAuth is not configured" })
  const failed = await check({ ...legacy, CHECKPOINTS: { list() { throw new Error(secret) } } as unknown as R2Bucket })
  expect(failed.status).toBe(503)
  const body = await failed.json()
  expect(body).toMatchObject({ ok: false, checks: { checkpoints: { ok: false, detail: "checkpoint storage unavailable" } } })
  expect(JSON.stringify(body)).not.toContain(secret)
})

it("matches the previous readiness report across all probe outcomes", () => {
  const policy = workerRoutesBackend.workerRouteStep("health")
  for (let bits = 0; bits < 256; bits++) {
    const apiToken = Boolean(bits & 1), vault = Boolean(bits & 2), checkpoints = Boolean(bits & 4)
    const settings = Boolean(bits & 8), identity = { ok: Boolean(bits & 16) }
    const vaultDetailAvailable = Boolean(bits & 32), github = Boolean(bits & 64)
    const settingsStatus = bits & 128 ? "429" : undefined
    const actual = workerReadiness({ apiToken, vault, vaultDetailAvailable, github, checkpoints, settings, settingsStatus, identity })
    const checks = {
      apiToken: { ok: apiToken },
      vault: { ok: vault, ...(vaultDetailAvailable ? {} : { detail: policy.vault }) },
      github: github ? { ok: true } : { ok: false, detail: policy.github },
      checkpoints: checkpoints ? { ok: true } : { ok: false, detail: policy.checkpoints },
      settings: settings ? { ok: true } : { ok: false, detail: settingsStatus ? "status 429" : policy.settings },
      identity,
    }
    const ok = policy.required.every(name => checks[name].ok)
    expect(actual).toEqual({ ok, checks, status: ok ? 200 : 503, headers: { "cache-control": "no-store" } })
  }
})

it("reads settings status only on failure and hides thrown status errors", async () => {
  for (const outcome of ["ok", "refused", "throws"]) {
    const reads: string[] = []
    const settings = {
      get ok() { reads.push("ok"); return outcome === "ok" },
      get status() {
        reads.push("status")
        if (outcome === "throws") throw new Error(secret)
        return 429
      },
    }
    const SETTINGS = { getByName: () => ({ fetch: async () => settings }) } as unknown as Env["SETTINGS"]
    const response = await check({ SETTINGS, TENANCY_MODE: "legacy", SIGNUP_ENABLED: undefined, BETTER_AUTH_SECRET: undefined })
    const ok = outcome === "ok"
    expect(reads).toEqual(ok ? ["ok"] : ["ok", "status"])
    expect(response.status).toBe(ok ? 200 : 503)
    const body = await response.json<{ checks: { settings: unknown } }>()
    expect(body.checks.settings).toEqual(ok ? { ok } : { ok, detail: outcome === "throws" ? "settings unavailable" : "status 429" })
  }
})

it("keeps span labels independent of private IDs and malformed escapes", () => {
  expect(suffixLabel([])).toBe("state")
  expect(suffixLabel(["messages"])).toBe("messages")
  expect(suffixLabel(["turns", secret, "reply"])).toBe("turns/{value}/{value}")
  expect(suffixLabel(["%2F", "%zz"])).toBe("%2F/{value}")
})
