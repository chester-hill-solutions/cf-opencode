import { env } from "cloudflare:test"
import { expect, it } from "vitest"
// @ts-expect-error SQL text asset applied by the test harness
import authMigration from "../migrations/0002_auth_identity.sql?raw"
// @ts-expect-error SQL text asset applied by the test harness
import transferMigration from "../migrations/0003_work_run_transfers.sql?raw"
import type { Env } from "../src/env"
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
