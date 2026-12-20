/// <reference types="bun" />
/** Offline, loopback-only regression for one CLI issue turn across a Worker restart. */
import assert from "node:assert/strict"
import { builtinModules } from "node:module"
import { readdir, chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import type { ConversationState } from "../src/state"
import { dispatchPromptID } from "../src/conversation/session-host"
import { readWorkTurnLink } from "../src/work-turn-link"
import { bytesToHex } from "../src/control-auth"
import { accountingPolicyConfig, accountingPolicyStart } from "../test/helpers/accounting-policy"
import { applyMigration } from "../test/helpers/tenancy-schema"
import { usageLogResponse } from "../test/helpers/usage-log"
import { setAccountQuotaPolicy, setTenantQuotaPolicy } from "../src/tenancy-quota"

import { delegationGuest } from "./delegation-guest"
import { parseDelegationSubmission, delegationPrompt } from "../src/delegation"
import type { DelegationHandle } from "../src/delegation-handle"

const project = dirname(import.meta.dir)
const conversation = "tenant:portable:agent:issue:work"
const sessionID = "ses_portable_issue"
const approvalID = "perm_portable_issue"
const issueURL = "https://github.com/example/portable-fixture/issues/42"
const issue = { title: "Check the synthetic handoff", body: "Return a bounded fixture report.", url: issueURL }
const delegated = process.argv.includes("--delegation")
const nativeGuest = process.argv.includes("--native-guest")
assert.ok(!nativeGuest || delegated)
const delegation = { version: 1, goal: issue.title, workspace: { class: "disposable" },
  context: [{ kind: "caller_note", content: issue.body }], acceptanceCriteria: ["Return the report"], policy: { actionGrants: ["edit"] } }
const parsed = parseDelegationSubmission({ delegation, text: issue.title, idempotencyKey: "delegation-134" })
assert.ok(parsed.envelope)
const allowStart = Promise.withResolvers<boolean>()
let guest: Awaited<ReturnType<typeof delegationGuest>> | undefined
const prompt = delegated ? delegationPrompt(issue.title, parsed.envelope) : `# ${issue.title}\n\nSource: ${issueURL}\n\n${issue.body}`
const partial = "The synthetic issue is open."
const reply = "The synthetic issue handoff was verified."
const apiToken = "local-synthetic-api-token"
const tenantKey = await (async () => {
  const kid = bytesToHex(crypto.getRandomValues(new Uint8Array(12)))
  const secret = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")
  return `ska_v1_${kid}_${secret}`
})()
const data = (value: unknown) => Response.json({ data: value })
const empty = () => new Response(null, { status: 204 })
const sessionPath = `/api/session/${sessionID}`

type RPC = { isError?: boolean; structuredContent?: unknown; content?: { text?: string }[] }

const lostAck = process.argv.includes("--lost-ack")
function runtimeFixture() {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const retried = Promise.withResolvers<number>()
  let restarted = false
  let releasedAt: number | undefined
  let starts = 0
  const prompts: string[] = []
  const routes: string[] = []
  const decisions: unknown[] = []
  const request = { id: approvalID, action: "shell", resources: ["printf synthetic-fixture"], sessionID }
  const created = Date.now()
  const comment = (final: boolean) => ({ id: "a_portable_issue", type: "assistant", content: [{ type: "text", text: final ? reply : partial }],
    time: { created, ...(final ? { completed: Date.now() } : {}) }, ...(final ? { finish: "stop", cost: 0.001, tokens: { input: 10, output: 2 } } : {}) })
  async function acceptPrompt(input: Request) {
    const payload = await input.json() as { id?: unknown; text?: unknown; parts?: { text?: unknown }[] }
    const value = payload.text ?? payload.parts?.map(part => part.text).join("")
    assert.equal(value, prompt)
    assert.equal(typeof payload.id, "string")
    await guest?.accept(String(payload.id))
    prompts.push(String(payload.id))
    return lostAck ? new Response(null, { status: 503 }) : data({})
  }
  function livePermission() {
    if (prompts.length === 1 && !decisions.length) return data(request)
    return Response.json({ _tag: "PermissionNotFoundError", requestID: approvalID }, { status: 404 })
  }
  async function context() {
    if (!lostAck) return data(prompts.length ? [
      { id: prompts[0], type: "user", content: [{ type: "text", text: prompt }] }, comment(decisions.length === 1),
    ] : [])
    if (restarted) {
      if (releasedAt === undefined) {
        entered.resolve()
        await release.promise
        releasedAt = performance.now()
      } else retried.resolve(performance.now() - releasedAt)
    }
    return data([])
  }
  async function runtime(input: Request, pathname: string): Promise<Response> {
    if (pathname === `${sessionPath}/prompt` && input.method === "POST") return acceptPrompt(input)
    if (pathname === `${sessionPath}/permission/${approvalID}` && input.method === "GET") return livePermission()
    if (pathname === `${sessionPath}/permission/${approvalID}/reply` && input.method === "POST") {
      assert(routes.includes(`GET 4001/opencode${sessionPath}/permission/${approvalID}`), "recheck the exact permission before replying")
      assert.equal(decisions.length, 0)
      decisions.push(await input.json())
      return empty()
    }
    if (pathname === `${sessionPath}/context`) return context()
    if (pathname === `/api/experimental/session/${sessionID}/log`) {
      return logResponse(input)
    }
    return routineRuntime(pathname)
  }
  function logResponse(input: Request) {
    const finished = decisions.length > 0
    const execution = finished ? "succeeded" : prompts.length ? "running" : undefined
    return usageLogResponse(input, sessionID, finished ? [comment(true)] : [], { execution })
  }
  function routineRuntime(pathname: string): Response {
    if (pathname === "/api/config") return Response.json(accountingPolicyConfig)
    if (["/api/session", sessionPath].includes(pathname)) return data({ id: sessionID })
    if (pathname === `${sessionPath}/model`) return empty()
    if (pathname === `${sessionPath}/form`) return data([])
    if (pathname === `${sessionPath}/permission`) return data(!lostAck && prompts.length && !decisions.length ? [request] : [])
    if (pathname === "/api/event") return new Response("")
    throw new Error(`Unexpected synthetic runtime request ${pathname}`)
  }
  let provisioning: ReturnType<typeof delegationGuest> | undefined
  async function provisionAfterCallerExit() {
    if (delegated && !await allowStart.promise) throw new Error("Caller did not finish")
    if (nativeGuest) guest = await (provisioning ??= delegationGuest())
  }
  async function control(pathname: string): Promise<Response> {
    await provisionAfterCallerExit()
    if (pathname === "/status") return Response.json(guest ? await guest.status() : { initialized: true })
    if (pathname === "/start") {
      starts++
      if (guest) return Response.json(await guest.start())
      return Response.json(accountingPolicyStart)
    }
    if (pathname === "/configure") return Response.json({ ok: true })
    if (pathname === "/checkpoint") return empty()
    throw new Error(`Unexpected synthetic control request ${pathname}`)
  }
  async function fetcher(input: Request) {
    const url = new URL(input.url)
    routes.push(`${input.method} ${url.port}${url.pathname}`)
    if (url.hostname !== "runtime.fixture") throw new Error("Outbound network refused by local fixture")
    if (url.port === "4001" && url.pathname.startsWith("/opencode/")) return runtime(input, url.pathname.slice("/opencode".length))
    if (url.port === "4001") return control(url.pathname)
    throw new Error("Unconfigured synthetic runtime port")
  }
  return { fetcher, prompts, decisions, routes, starts: () => starts, entered, release, retried, restart() { restarted = true } }
}

async function buildLocalWorker(directory: string, fixture: ReturnType<typeof runtimeFixture>) {
  const wrangler = dirname(Bun.resolveSync("wrangler", project))
  const { build } = await import(pathToFileURL(Bun.resolveSync("esbuild", wrangler)).href)
  const { Miniflare, convertV4MiniflareOptions, Response: ServiceResponse } = await import(pathToFileURL(Bun.resolveSync("miniflare", wrangler)).href)
  const bundle = join(directory, "worker.mjs")
  await build({ entryPoints: [join(project, "src/index.ts")], outfile: bundle, bundle: true, format: "esm", platform: "neutral",
    target: "es2022", external: ["cloudflare:*", "node:*", ...builtinModules], mainFields: ["browser", "module", "main"],
    conditions: ["workerd", "worker", "browser"], logLevel: "silent" })
  function open(port: number) {
    return new Miniflare(convertV4MiniflareOptions({ host: "127.0.0.1", port, resourcePersistencePath: join(directory, "storage"), workers: [{
      name: "aboiteau-portable-cli-fixture", rootPath: directory, scriptPath: bundle, modules: true,
      compatibilityDate: "2026-08-22", compatibilityFlags: ["nodejs_compat"],
      durableObjects: { CONVERSATION: { className: "Conversation", useSQLite: true }, SETTINGS: { className: "Settings", useSQLite: true } },
      d1Databases: ["TENANCY"], r2Buckets: ["CHECKPOINTS"], bindings: { OPERATOR_TOKEN: apiToken, MCP_ENABLED: "1", VAULT_MASTER_KEY: "ab".repeat(32),
        CONTAINER_URL: "http://runtime.fixture", POLL_SECONDS: "2", EVENTED_FRESH_CONVERSATIONS: "false" },
      outboundService: async (request: Request) => {
        const response = await fixture.fetcher(request)
        return new ServiceResponse(response.status === 204 ? null : await response.arrayBuffer(), {
          status: response.status, headers: Object.fromEntries(response.headers),
        })
      },
    }] }))
  }
  return open
}

async function cli(origin: string, directory: string, flags: string[]) {
  const command = Bun.spawn([process.execPath, "--no-env-file", join(project, "tools/cli/main.ts"), ...flags], {
    cwd: project, env: { HOME: directory, PATH: `${directory}${delimiter}/usr/bin:/bin`, CF_OPENCODE_URL: origin, ABOITEAU_API_KEY: tenantKey,
      GH_FIXTURE_JSON: JSON.stringify(issue) }, stdout: "pipe", stderr: "pipe",
  })
  const [status, stdout, stderr] = await Promise.all([command.exited, new Response(command.stdout).text(), new Response(command.stderr).text()])
  assert.equal(status, 0, stderr)
  return JSON.parse(stdout) as unknown
}

async function rpc(origin: string, name: string, args: Record<string, unknown>, token = tenantKey) {
  return fetch(`${origin}/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream",
    "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    redirect: "error", signal: AbortSignal.timeout(10_000) })
}

async function mcp(origin: string, name: string, args: Record<string, unknown>): Promise<RPC> {
  const response = await rpc(origin, name, args)
  const raw = await response.text()
  assert.equal(response.status, 200, raw)
  return parseRPC(raw)
}

function parseRPC(raw: string) {
  const line = raw.split("\n").find(row => row.startsWith("data: "))
  return (JSON.parse(line?.slice(6) ?? raw) as { result: RPC }).result
}

async function waitFor<T>(label: string, read: () => Promise<T | undefined>): Promise<T> {
  const until = Date.now() + (nativeGuest ? 60_000 : 20_000)
  for (;;) {
    const value = await read()
    if (value !== undefined) return value
    if (Date.now() >= until) throw new Error(`${label} did not become observable`)
    await Bun.sleep(200)
  }
}

async function visibleApproval(origin: string, turnID: string) {
  const result = await mcp(origin, "questions", { conversation })
  if (result.isError) return undefined
  const { questions } = result.structuredContent as { questions: { id: string; turnID: string; kind: string }[] }
  return questions.find(question => question.id === approvalID && question.turnID === turnID && question.kind === "permission")
}

async function verifiedStatus(origin: string, turnID: string) {
  const value = await mcp(origin, "status", { conversation, turn: turnID })
  if (value.isError) throw new Error("Exact MCP status was unavailable")
  const { turn } = value.structuredContent as { turn: { id: string; state: string; sessionID: string; attention?: string; accounting: { state: string } } }
  assert.equal(turn.id, turnID)
  assert.equal(turn.sessionID, sessionID)
  return turn
}

async function verifySecondClient(origin: string, turnID: string, fixture: ReturnType<typeof runtimeFixture>) {
  const exact = { conversation, turn: turnID }
  assert.equal((await rpc(origin, "status", exact, apiToken)).status, 403)
  const pending = await waitFor("Original scoped approval after reopen", () => visibleApproval(origin, turnID))
  assert.equal((await verifiedStatus(origin, turnID)).attention, "approval")
  const snapshot = await mcp(origin, "read", exact)
  assert.deepEqual(snapshot.structuredContent, { available: true, reply: partial, replay: "retained" })
  const answer = { ...exact, questionID: pending.id, decision: "once" }
  const wrong = await mcp(origin, "answer", { ...answer, turn: "turn_wrong" })
  assert.equal(wrong.isError, true)
  assert.match(wrong.content?.[0]?.text ?? "", /409 foreign_turn/)
  assert.equal(fixture.decisions.length, 0)
  const accepted = await mcp(origin, "answer", answer)
  assert.deepEqual(accepted.structuredContent, { ok: true })
  const repeated = await mcp(origin, "answer", answer)
  assert.equal(repeated.isError, true)
  assert.match(repeated.content?.[0]?.text ?? "", /409 (?:not_pending|foreign_turn)/)
  assert.deepEqual(fixture.decisions, [{ decision: "once" }])
  await waitFor("Original turn completion and accounting acknowledgement", async () => {
    const turn = await verifiedStatus(origin, turnID)
    return turn.state === "completed" && turn.accounting.state === "settled" ? turn : undefined
  })
  const final = await mcp(origin, "read", exact)
  assert.deepEqual(final.structuredContent, { available: true, reply, replay: "retained" })
}

type LocalWorker = ReturnType<Awaited<ReturnType<typeof buildLocalWorker>>>

async function unattendedWake(origin: string, fixture: ReturnType<typeof runtimeFixture>, restart: () => Promise<LocalWorker>) {
  const submit = () => fetch(`${origin}/api/conversations/${encodeURIComponent(conversation)}/messages`, {
    method: "POST", headers: { authorization: `Bearer ${tenantKey}`, "content-type": "application/json" },
    body: JSON.stringify({ text: prompt, idempotencyKey: "lost-ack" }), redirect: "error", signal: AbortSignal.timeout(15_000),
  })
  const response = await submit()
  const first = await response.json() as { error: string; turn: { id: string; state: string } }
  assert.equal(response.status, 502)
  assert.match(first.error, /outcome is unknown/)
  assert.equal(first.turn.state, "unknown")
  assert.equal(fixture.prompts.length, 1)
  const [promptID] = fixture.prompts
  assert.ok(promptID)
  const worker = await restart()
  // Wait on the offline destination, not on a status endpoint or an alarm driver.
  const timeout = AbortSignal.timeout(30_000)
  const expired = new Promise<never>((_, reject) => timeout.addEventListener("abort", () => reject(new Error("No autonomous wake"))))
  try {
    await Promise.race([fixture.entered.promise, expired])
    const namespace = await worker.getDurableObjectNamespace("CONVERSATION")
    const peer = namespace.get(namespace.idFromName(conversation + "-peer"))
    const state = await Promise.race([peer.fetch("https://conversation/state"), expired])
    assert.equal(state.status, 200)
    await state.text()
  } finally {
    fixture.release.resolve()
  }
  const delay = await Promise.race([fixture.retried.promise, expired])
  assert.ok(delay >= 1_000, "expected a later timer, not a second context read in the same observation")
  const namespace = await worker.getDurableObjectNamespace("CONVERSATION")
  const original = namespace.get(namespace.idFromName(conversation))
  const snapshot = await original.fetch("https://conversation/state")
  assert.equal(snapshot.status, 200)
  const state = await snapshot.json() as ConversationState
  const hold = state.budgetReservation
  assert.ok(hold?.dispatched && hold.date)
  assert.equal(dispatchPromptID(hold.reservationID), promptID)
  assert.deepEqual(state.turns?.map(turn => [turn.id, turn.reservationID, turn.state]), [[first.turn.id, hold.reservationID, "unknown"]])
  assert.equal(state.queue?.length ?? 0, 0)
  const retained = await verifiedStatus(origin, first.turn.id)
  assert.equal(retained.state, "unknown")
  assert.equal(retained.accounting.state, "held")
  const replay = await submit()
  assert.equal(replay.status, 200)
  const result = await replay.json() as { replayed: boolean; turn: { id: string; state: string } }
  assert.equal(result.replayed, true)
  assert.equal(result.turn.id, first.turn.id)
  assert.equal(result.turn.state, "unknown")
  assert.deepEqual(fixture.prompts, [promptID])
  console.log(JSON.stringify({ fixture: "unattended workerd observation", turnID: first.turn.id, promptCount: 1,
    peerWhileBlocked: true, unknownHeld: true, autonomousRetryMs: Math.round(delay) }))
}

const directory = await mkdtemp(join(tmpdir(), "aboiteau-portable-cli-"))
const fixture = runtimeFixture()
let local: LocalWorker | undefined
try {
  const gh = join(directory, "gh")
  await writeFile(gh, '#!/bin/sh\n[ "$#" -eq 5 ] && [ "$1" = issue ] && [ "$2" = view ] && [ "$3" = https://github.com/example/portable-fixture/issues/42 ] && [ "$4" = --json ] && [ "$5" = title,body,url ] && [ -z "${OPERATOR_TOKEN+x}" ] && [ "$GH_PROMPT_DISABLED" = 1 ] || exit 12\nprintf \'%s\' "$GH_FIXTURE_JSON"\n')
  await chmod(gh, 0o700)
  const open = await buildLocalWorker(directory, fixture)
  local = open(0)
  const url = await local.ready, origin = url.origin
  const db = await local.getD1Database("TENANCY")
  const migrationDb = db as unknown as Parameters<typeof applyMigration>[0]
  for (const file of ["0001_tenancy.sql", "0004_api_keys.sql", "0005_tenancy_quota.sql", "0006_quota_integration.sql"]) {
    const sql = await Bun.file(join(project, "migrations", file)).text()
    await applyMigration(migrationDb, sql)
  }
  const now = Date.now()
  await db.prepare("INSERT INTO tenants (id, slack_team_id, name, created_at) VALUES ('portable','TPORTABLE','Portable',?1)").bind(now).run()
  await db.prepare("INSERT INTO agents (id, tenant_id, name, created_at) VALUES ('issue','portable','Issue',?1)").bind(now).run()
  const quotaDb = db as unknown as Parameters<typeof setAccountQuotaPolicy>[0]
  await setAccountQuotaPolicy(quotaDb, { maxContainers: 10 }, { now })
  await setTenantQuotaPolicy(quotaDb, "portable", { maxContainers: 10 }, { now })
  const kid = tenantKey.split("_")[2] ?? ""
  const digest = bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(tenantKey))))
  await db.prepare("INSERT INTO api_keys (id, token_sha256, token_prefix, tenant_id, agent_id, scope_kind, slack_team_id, channel_id, capabilities, name, created_by, created_at) VALUES (?1, ?2, ?3, 'portable', NULL, 'tenant', NULL, NULL, ?4, 'smoke', 'operator', ?5)")
    .bind(kid, digest, tenantKey.slice(0, 16), JSON.stringify(["conversations:read","conversations:submit","conversations:control","settings:write","usage:read","keys:manage"]), now).run()
  const settings = await fetch(`${origin}/api/settings`, { method: "PUT", headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
    body: JSON.stringify({ dailyBudgetUSD: 1, pollSeconds: 2, streaming: false }), redirect: "error" })
  assert.equal(settings.status, 200, await settings.text())
  const restart = async () => {
    await local?.dispose()
    local = undefined
    fixture.restart()
    local = open(Number(url.port))
    assert.equal((await local.ready).origin, origin)
    return local
  }
  if (delegated) await verifyDelegation(origin, restart)
  else if (lostAck) await unattendedWake(origin, fixture, restart)
  else await verifyIssue(origin, restart)
} catch (error) {
  console.error("Synthetic runtime calls", fixture.routes)
  throw error
} finally {
  allowStart.resolve(false)
  try { await local?.dispose() }
  finally {
    try { await guest?.close() }
    finally { await rm(directory, { recursive: true, force: true }) }
  }
}

async function verifyIssue(origin: string, restart: () => Promise<LocalWorker>) {
  const submit = ["submit", "--conversation", conversation, "--issue", issueURL, "--key", "portable-fixture-issue"]
  const first = await cli(origin, directory, submit) as { turn: { id: string }; replayed: boolean }
  assert.equal(first.replayed, false)
  const turnID = first.turn.id
  const saved = await cli(origin, directory, ["link", "--conversation", conversation, "--turn", turnID]) as { url: string }
  const work = new URL(saved.url)
  assert.equal(work.origin, origin)
  assert.equal(work.pathname, "/workspace/")
  assert.deepEqual([...work.searchParams.keys()], ["conversation", "turn"])
  assert.deepEqual(readWorkTurnLink(work.search), { conversation, turnID })
  await waitFor("Original scoped approval", () => visibleApproval(origin, turnID))
  const firstStarts = fixture.starts()
  await restart()
  await verifySecondClient(work.origin, turnID, fixture)
  assert.ok(fixture.starts() > firstStarts, "restarted worker reverified the existing runtime")
  const replayed = await cli(work.origin, directory, submit)
  assert.deepEqual((replayed as typeof first).turn.id, turnID)
  assert.equal((replayed as typeof first).replayed, true)
  assert.equal(fixture.prompts.length, 1)
  console.log(JSON.stringify({ status: "passed", fixture: "offline local Worker + durable SQLite + synthetic issue/runtime", turnID,
    linkedExactTurn: true, workerRestarted: true, scopeAndSecondClientVerified: true, accountingSettled: true, promptCount: fixture.prompts.length, approvalCount: fixture.decisions.length }))
}

async function submitFromEmptyHome(origin: string, input: object) {
  const home = await mkdtemp(join(tmpdir(), "delegating-caller-"))
  try {
    const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", "-e", `
      const { url, token, body } = await Bun.stdin.json()
      const response = await fetch(url, { method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
        headers: { authorization: "Bearer " + token, accept: "application/json, text/event-stream", "content-type": "application/json" },
        body: JSON.stringify(body) })
      if (!response.ok) process.exit(1)
      process.stdout.write(await response.text())
    `], { cwd: home, env: { HOME: home, TMPDIR: home }, stdout: "pipe", stderr: "ignore",
      stdin: new Blob([JSON.stringify({ url: origin + "/mcp", token: tenantKey, body: {
        jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "submit", arguments: { conversation, ...input } },
      } })]) })
    const [status, raw] = await Promise.all([child.exited, new Response(child.stdout).text()])
    assert.equal(status, 0)
    assert.deepEqual(await readdir(home), [])
    return parseRPC(raw)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

async function verifyDelegation(origin: string, restart: () => Promise<LocalWorker>) {
  const input = { text: issue.title, idempotencyKey: "delegation-134", delegation }
  const receipt = await submitFromEmptyHome(origin, input)
  assert.ok(!receipt.isError)
  const value = receipt.structuredContent as { handle: DelegationHandle; queued: boolean; replayed: boolean }
  const { turnID, workspace } = value.handle
  assert.equal(value.handle.conversation, conversation)
  assert.equal(value.handle.state, "queued")
  assert.ok(value.queued && !value.replayed && turnID)
  assert.deepEqual(workspace, { requestedClass: "disposable", status: "not_provisioned", reference: null })
  assert.equal(fixture.prompts.length, 0)
  const post = (body: object) => fetch(`${origin}/api/conversations/${encodeURIComponent(conversation)}/messages`, {
    method: "POST", headers: { authorization: `Bearer ${tenantKey}`, "content-type": "application/json" },
    body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(10_000),
  })
  const conflict = await post({ ...input, delegation: { ...delegation, acceptanceCriteria: ["Different"] } })
  assert.equal(conflict.status, 409)
  assert.equal((await conflict.json() as { error: string }).error, "idempotency_conflict")
  assert.equal(fixture.starts(), 0)
  allowStart.resolve(true)
  await waitFor("Delegated approval", () => visibleApproval(origin, turnID))
  await restart()
  await verifySecondClient(origin, turnID, fixture)
  const replay = await post(input)
  assert.equal(replay.status, 200)
  const result = await replay.json() as typeof value
  assert.ok(result.replayed)
  assert.equal(result.handle.turnID, turnID)
  assert.equal(fixture.prompts.length, 1)
  const [message] = fixture.prompts
  assert.ok(message)
  if (nativeGuest) {
    assert.ok(guest)
    await guest.verify(message)
  }
  console.log("Delegation: empty caller exited before startup, conflict refused, one prompt, one answer, HTTP replay after Worker restart")
}
