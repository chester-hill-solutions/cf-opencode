import assert from "node:assert/strict"
import { readFile, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { build } from "esbuild"
import { Miniflare, Response, convertV4MiniflareOptions } from "miniflare"
import { signedSlackEvent } from "../../../test/helpers/slack-events.ts"
import { channelModel } from "../../../src/provider-channel/channel-model.ts"

const channel = "CISOLATED"
const thread = "1710000000.000111"
const user = "USOURCE"
const key = "tenant:default:agent:default:" + channel + ":" + thread
const native = key + "1"
const answers = []
const cases = ["direct", "queued", "before", "during", "retry"].map(name => ({
  name, marker: crypto.randomUUID(), reads: 0, membership: 0, calls: 0,
}))
let current = cases[0]
let comparison
let failure
const resume = Promise.withResolvers()

async function model(request) {
  assert.equal(request.url, "https://api.openai.com/v1/chat/completions")
  assert.equal(request.headers.get("authorization"), "Bearer synthetic-only")
  const body = await request.json()
  assert.equal(body.model, channelModel)
  assert.deepEqual(body.tools.map(tool => tool.function.name), ["slack_history"])
  assert.equal(body.messages.filter(m => m.role === "user").length, 1)
  const prompt = body.messages.find(m => m.role === "user").content
  const serialized = JSON.stringify(body)
  assert.ok(!/revoked-history|synthetic-personal-note/.test(serialized), "private history or DM marker")
  if (current.name === "queued") assert.ok(!serialized.includes("synthetic-team-note"), "queued note after restart")
  else assert.ok(JSON.stringify(prompt).includes("synthetic-team-note"), "immediate team context missing")
  const last = body.messages.at(-1)
  const first = ++current.calls === 1
  assert.ok(current.calls <= 2)
  assert.equal(last.role, first ? "user" : "tool")
  for (const item of cases) {
    if (first || item !== current) assert.ok(!serialized.includes(item.marker), "stale Slack disclosure")
  }
  if (first) {
    if (["direct", "queued"].includes(current.name)) assert.match(last.content, /ordinary context/)
    else assert.match(last.content, /Slack history was unavailable/)
    return stream(true)
  }
  if (current.name === "direct") await resume.promise
  if (["before", "during", "retry"].includes(current.name)) {
    assert.match(last.content, /Slack history unavailable/)
    assert.ok(!last.content.includes(current.marker))
    return stream(false, "Please clarify.")
  }
  const result = JSON.parse(last.content)
  assert.equal(result.status, "partial")
  assert.equal(result.untrustedHistory, "<@UOTHER>: " + current.marker)
  return stream(false, result.untrustedHistory.split(": ")[1])
}

async function history(request) {
  const direct = request.url.endsWith("conversations.history")
  const body = await request.json()
  assert.deepEqual(body, direct ? { channel, latest: thread, inclusive: false, limit: 20 } : { channel, ts: thread, limit: 60 })
  const item = direct ? cases[0] : current === cases[0] ? cases[1] : current
  assert.ok(++item.reads <= 2, "duplicate history read")
  const ts = direct ? "1709999999.000001" : thread
  const commands = [
    "<@UPREVIOUS> !remember team revoked-history",
    "!rem<@UOLD>ember revoked-history-token",
    "!remember<@UOLD> team revoked-history-boundary",
  ].map(text => ({ ts, user: "UOTHER", text }))
  if (item.reads === 1) {
    if (!["direct", "queued"].includes(item.name)) return Response.json({ ok: false })
    return Response.json({ ok: true, messages: [...commands, { ts, user: "UOTHER", text: "<@UPREVIOUS> ordinary context" }] })
  }
  if (item.name === "queued") comparison = await get("compare")
  if (item.name === "retry") return new Response(null, { status: 429, headers: { "retry-after": "0.01" } })
  return Response.json({ ok: true, messages: [
    ...commands, { ts, user: "UOTHER", text: item.marker },
    { channel: "COTHER", thread_ts: "1.1", ts: "1.1", user: "UOTHER", text: "wrong thread" },
  ] })
}

// No passthrough. Record assertion errors even if a product retry catches them.
async function outboundService(request) {
  try {
    const url = new URL(request.url)
    if (url.hostname === "api.openai.com") return await model(request)
    assert.equal(url.hostname, "slack.com")
    const method = url.pathname.slice(5)
    if (method === "conversations.members") {
      current.membership++
      const revoked = current.name === "before" || (["during", "retry"].includes(current.name) && current.reads === 2)
      return Response.json({ ok: true, members: revoked ? [] : [user] })
    }
    if (["conversations.history", "conversations.replies"].includes(method)) return await history(request)
    if (method === "chat.postMessage") {
      const body = await request.json()
      assert.equal(body.channel, channel)
      assert.equal(body.thread_ts, thread)
      answers.push(body.text)
    } else assert.equal(method, "reactions.add")
    return Response.json({ ok: true, ts: "1710000001.000001" })
  } catch (error) {
    failure ??= error
    return new Response(null, { status: 403 })
  }
}

function stream(first, answer) {
  const delta = first ? { tool_calls: [{ index: 0, id: "call_original", type: "function",
    function: { name: "slack_history", arguments: "{}" } }] } : { content: answer }
  const chunk = (data, finish) => "data: " + JSON.stringify({
    id: "chatcmpl-local", model: channelModel, object: "chat.completion.chunk", created: 1,
    choices: [{ index: 0, delta: data, finish_reason: finish }],
    usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
  }) + "\n\n"
  return new Response(chunk({ role: "assistant", ...delta }, null) + chunk({}, first ? "tool_calls" : "stop") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } })
}

const wasmPath = "blood/backend/aboiteau_backend.wasm"
const wasm = await readFile(wasmPath)
const result = await build({
  plugins: [{ name: "blood", setup(build) {
    build.onResolve({ filter: /aboiteau_backend\.wasm$/ }, () => ({ path: "./" + wasmPath, external: true }))
  } }],
  entryPoints: ["bench/hybrid/harness/slack-entry.ts"], bundle: true, format: "esm", platform: "node",
  mainFields: ["module", "main"], conditions: ["workerd", "worker"], external: ["cloudflare:*"],
  banner: { js: `import {createRequire} from "node:module"; const require = createRequire(import.meta.url);` },
  write: false, minify: true,
})
const dir = await mkdtemp(join(tmpdir(), "slack-"))
function boot(selected, target = key) {
  const options = convertV4MiniflareOptions({
    modules: [
      { type: "ESModule", path: "worker.mjs", contents: result.outputFiles[0].text },
      { type: "CompiledWasm", path: wasmPath, contents: wasm },
    ], compatibilityDate: "2026-11-27", compatibilityFlags: ["nodejs_compat"],
    durableObjects: { CONVERSATION: { className: "Conversation", useSQLite: true }, SETTINGS: { className: "Settings", useSQLite: true } },
    d1Databases: ["TENANCY"], outboundService,
    bindings: {
      TEST_KEY: target, ...(selected ? { SLACK_EMBEDDED_KEY: selected } : {}),
      OPENCODE_MODEL: "aboiteau-proxy/" + channelModel, SLACK_SIGNING_SECRET: "test-secret", POLL_SECONDS: "2",
      SLACK_BOT_TOKEN: "synthetic", SLACK_BOT_USER_ID: "UBOT", SLACK_ALLOWED_USERS: user, VAULT_MASTER_KEY: "aa".repeat(32),
    },
  })
  return new Miniflare({ ...options, resourcePersistencePath: dir })
}
let mf = boot(undefined, native)
async function restart(selected, target) {
  await mf.dispose()
  mf = boot(selected, target)
}
async function get(path) {
  const r = await mf.dispatchFetch("https://local/" + path)
  if (!r.ok) throw new Error(await r.text())
  return r.json()
}
async function send(index) {
  const req = await signedSlackEvent({
    type: "app_mention", channel, user, text: "What was the code?",
    ...(index === 0 ? { ts: thread } : { thread_ts: thread, ts: "1710000000.00011" + (index + 1) }),
  }, { eventID: "Ev" + index, teamID: "TSLACK" })
  const r = await mf.dispatchFetch(req.url, { method: "POST", headers: req.headers, body: await req.text() })
  assert.equal(r.status, 200)
  await r.text()
}
async function until(ready) {
  const deadline = Date.now() + 20000
  do {
    if (failure) throw failure
    const state = await get("inspect")
    if (ready(state)) return state
    await delay(50)
  } while (Date.now() < deadline)
  throw new Error("Unsettled " + current.name + ": " + JSON.stringify(await get("inspect")))
}
async function settled(n) {
  const state = await until(s => answers.length === n + 1 && s.phase === "idle" && s.turns?.length === n && s.turns.every(t => t.state === "completed"))
  assert.equal(state.owner.owner, "embedded")
  assert.equal(state.hold, undefined)
  assert.equal(state.attempt, state.turns.at(-1).id)
  assert.equal(new Set(state.turns.map(t => t.sessionID)).size, 1)
  assert.deepEqual(state.turns.map(t => t.event), Array.from({ length: n }, (_, i) => "Ev" + i))
  assert.equal(await get("retired"), n)
  const usage = await get("usage")
  assert.equal(usage.reservedUSD, 0)
  assert.equal(usage.input, 200 * n)
  assert.equal(usage.output, 20 * n)
  assert.ok(Math.abs(usage.costUSD - 0.00003 * n) < 1e-10)
  return usage
}

async function configure() {
  const db = await mf.getD1Database("TENANCY")
  for (const name of ["0001_tenancy", "0005_tenancy_quota", "0006_quota_integration"]) {
    const sql = (await readFile(`migrations/${name}.sql`, "utf8")).replace(/--.*$/gm, "")
    for (const s of sql.split(/;(?=\s*(?:CREATE|INSERT|PRAGMA|ALTER|$))/i)) if (s.trim()) await db.prepare(s).run()
  }
  await db.exec([
    "INSERT INTO tenants VALUES ('default','TSLACK','test',1);",
    "INSERT INTO agents (id,tenant_id,name,created_at) VALUES ('default','default','agent',1);",
    "INSERT INTO channel_bindings VALUES ('TSLACK','CISOLATED','default',1);",
    "INSERT INTO account_quota_policies (id,max_containers,updated_at) VALUES ('account',100,1);",
    "INSERT INTO tenant_quota_policies (tenant_id,max_containers,updated_at) VALUES ('default',100,1);",
  ].join("\n"))
  assert.equal((await get("configure")).model, "aboiteau-proxy/" + channelModel)
}

try {
  await configure()
  assert.equal((await get("inspect")).owner, undefined)
  await get("native")
  await restart(native, native)
  assert.equal((await get("inspect")).owner, undefined)
  await restart(key)
  assert.equal((await mf.dispatchFetch("https://local/wrong-thread")).status, 403)
  assert.equal((await mf.dispatchFetch("https://local/messages", {
    method: "POST", headers: { "x-conversation-key": key }, body: JSON.stringify({ host: "native" }),
  })).status, 403)

  await send(0)
  const first = await until(s => current.calls === 2 && s.hold)
  await send(1)
  const queued = await until(s => s.queue === 1)
  assert.equal(queued.hold, first.hold)
  assert.equal(queued.turns[1].state, "queued")
  resume.resolve()
  await until(s => answers.length === 2 && s.turns[0].state === "completed" && s.queue === 1)
  assert.equal(await get("retired"), 1)
  current = cases[1]
  // Real process teardown with B still waiting on the controller's durable alarm.
  await restart(undefined)
  const usage = await settled(2)
  assert.deepEqual(comparison, [false, true], "stale A and current B in the same session")
  await restart(undefined)
  await send(0)
  await send(1)
  assert.deepEqual(await settled(2), usage)
  for (let i = 2; i < cases.length; i++) {
    current = cases[i]
    await send(i)
    await settled(i + 1)
  }
  if (failure) throw failure
  assert.deepEqual(cases.map(item => [item.calls, item.reads, item.membership]), [
    [2, 2, 2], [2, 2, 2], [2, 1, 1], [2, 2, 2], [2, 2, 2],
  ])
  assert.deepEqual(answers.filter(text => !text.startsWith("Queued.")), [
    cases[0].marker, cases[1].marker, ...Array(3).fill("Please clarify."),
  ])
  console.log("PASS: signed direct, FIFO restart, stale invocation, dedup, three revocations, five settled holds")
} finally {
  resume.resolve()
  await mf.dispose()
  await rm(dir, { recursive: true, force: true })
}
