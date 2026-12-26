/// <reference types="bun" />
/** One disposable loopback deployment. Production Worker, local D1 and SQLite
 * Durable Objects. Capture synthetic verification mail and reject every egress. */
import assert from "node:assert/strict"
import { builtinModules } from "node:module"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import { AgentProviderStore } from "../src/agent-provider-store"
import { agentSettingsName } from "../src/vault"
import type { AgentRef } from "../src/tenancy"
import { applyMigration } from "../test/helpers/tenancy-schema"
import { mailbox, tokenFromMailbox } from "../test/helpers/auth-mailbox"

const root = dirname(import.meta.dir)
const vaultKey = "a5".repeat(32)
export const syntheticReply = "Only row A has a reference. Row B is unmatched."
const mailURL = "https://mail.invalid/outbox"
const entry = `
import worker from "./src/index.ts"
export * from "./src/index.ts"
export default { fetch(request, env, ctx) {
  const EMAIL = { send: async msg => {
    await fetch("${mailURL}", { method: "POST", body: JSON.stringify(msg) })
  }}
  const url = new URL(request.url)
  return worker.fetch(new Request(env.APP_ORIGIN + url.pathname + url.search, request), { ...env, EMAIL }, ctx)
} }`

async function bundle(directory: string) {
  const wrangler = dirname(Bun.resolveSync("wrangler", root))
  const load = (name: string) => import(pathToFileURL(Bun.resolveSync(name, wrangler)).href)
  const { build } = await load("esbuild")
  const path = join(directory, "worker.mjs")
  await build({ stdin: { contents: entry, resolveDir: root }, outfile: path, bundle: true, format: "esm",
    platform: "neutral", target: "es2022", external: ["cloudflare:*", "node:*", ...builtinModules],
    mainFields: ["browser", "module", "main"], conditions: ["workerd", "worker", "browser"], logLevel: "silent" })
  return { path, runtime: await load("miniflare") }
}

function staticFile(path: string) {
  const file = path === "/workspace/" ? "workspace/index.html" : path.slice(1)
  if (!/^(?:workspace\/index\.html|(?:assets|brand)\/[a-zA-Z0-9_-]+\.(?:css|js|svg|woff2))$/.test(file)) {
    return new Response(null, { status: 404 })
  }
  return new Response(Bun.file(join(root, "public", file)))
}

async function fixture(directory: string) {
  const { path, runtime } = await bundle(directory)
  const { Miniflare, convertV4MiniflareOptions, Response: LocalResponse } = runtime
  const outbox = mailbox()
  const egress: string[] = []
  const writes: string[] = []
  const secret = crypto.randomUUID()
  const apiToken = crypto.randomUUID()
  const providerKey = crypto.randomUUID()
  let requests = 0
  async function outboundService(request: Request) {
    if (request.url === "https://api.openai.com/v1/chat/completions" && request.method === "POST") {
      requests++
      assert(request.headers.get("authorization") === "Bearer " + providerKey)
      const body = await request.json() as { model: string; store: boolean; tools?: unknown }
      assert.equal(body.model, "gpt-6-luna")
      assert.equal(body.store, false)
      assert.equal(body.tools, undefined)
      return LocalResponse.json({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: syntheticReply } }],
        usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } })
    }
    if (request.url !== mailURL) {
      egress.push(new URL(request.url).hostname)
      return new LocalResponse(null, { status: 403 })
    }
    await outbox.send(await request.json())
    return new LocalResponse(null, { status: 204 })
  }

  function open() {
    return new Miniflare(convertV4MiniflareOptions({ host: "127.0.0.1", port: 0,
      resourcePersistencePath: join(directory, "storage"), workers: [{
        name: "objective-contract", rootPath: directory, scriptPath: path, modules: true,
        compatibilityDate: "2026-08-22", compatibilityFlags: ["nodejs_compat"],
        durableObjects: { CONVERSATION: { className: "Conversation", useSQLite: true }, SETTINGS: { className: "Settings", useSQLite: true } },
        d1Databases: ["TENANCY"], r2Buckets: ["CHECKPOINTS"], outboundService,
        bindings: { OPERATOR_TOKEN: apiToken, APP_ORIGIN: origin, EMAIL_FROM: "sender@example.invalid", SIGNUP_ENABLED: "true",
          BETTER_AUTH_SECRET: secret, VAULT_MASTER_KEY: vaultKey, PROVIDER_CHANNEL_MODES: "model", POLL_SECONDS: "2" },
      }] }))
  }
  // Preserve one browser origin while replacing the Worker and its private loopback port.
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const url = new URL(request.url)
    if (url.origin !== origin) return new Response(null, { status: 403 })
    if (!url.pathname.startsWith("/api/")) return staticFile(url.pathname)
    if (!url.pathname.startsWith("/api/auth/") && request.method !== "GET") writes.push(request.method + " " + url.pathname)
    const headers = Object.fromEntries(request.headers)
    delete headers.host
    headers["accept-encoding"] = "identity"
    const body = request.body && new Uint8Array(await request.arrayBuffer())
    const result = await fetch(new URL(url.pathname + url.search, await local.ready), {
      signal: AbortSignal.timeout(12_000), headers, method: request.method, body, redirect: "manual",
    })
    const output = new Headers(Object.fromEntries(result.headers))
    output.delete("set-cookie")
    for (const cookie of result.headers.getSetCookie()) output.append("set-cookie", cookie)
    return new Response(result.status === 204 ? null : await result.arrayBuffer(), { status: result.status, headers: output })
  } })
  const origin = server.url.origin
  let local = open()
  async function dispose() {
    await server.stop(true)
    await local.dispose()
  }
  try {
    const db = await local.getD1Database("TENANCY")
    for (const name of ["0001_tenancy", "0002_auth_identity", "0003_work_run_transfers"]) {
      await applyMigration(db, await Bun.file(join(root, "migrations", name + ".sql")).text())
    }
  } catch (cause) { await dispose(); throw cause }
  return {
    origin, apiToken, dispose, writes,
    requests: () => requests,
    prepare: async (agent: AgentRef) => {
      const settings = await local.getDurableObjectNamespace("SETTINGS")
      const stub = settings.get(settings.idFromName(agentSettingsName(agent)))
      const store = new AgentProviderStore(stub, agent, vaultKey)
      await store.save(await store.load(), "openai", { id: "cred_fixture", integrationID: "openai",
        label: "Local fixture", active: true, value: { type: "key", key: providerKey } })
      const changed = await stub.fetch("https://settings/put", { method: "POST",
        body: JSON.stringify({ model: "openai/gpt-6-luna", dailyBudgetUSD: 1 }) })
      assert.equal(changed.status, 200)
      await changed.text()
    },
    verification: () => tokenFromMailbox(outbox, "/verify-email"),
    restart: async () => { await local.dispose(); local = open(); await local.ready },
    verifyOffline: () => assert.deepEqual(egress, []),
  }
}

export type LocalWork = Awaited<ReturnType<typeof fixture>>

export async function withLocalWork(run: (app: LocalWork) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "aboiteau-objective-"))
  try {
    const app = await fixture(directory)
    try { await run(app); app.verifyOffline() } finally { await app.dispose() }
  } finally { await rm(directory, { force: true, recursive: true }) }
}
