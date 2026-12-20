import assert from "node:assert/strict"
import { checkLog, drop, snapshot } from "../../bench/hybrid/standalone/event-transcript.ts"
/** Trusted sidecar in a network-none namespace. No provider transport. */
import { gunzipSync } from "node:zlib"
import { OpenCode } from "../../runtime/opencode/node_modules/@opencode/client/dist/promise/index.js"
import { ACCOUNTING_POLICY_ID } from "../../src/accounting-policy"
import { latestAssistantReply, isSettled, type MessageInfo } from "../../src/messages"
import { channelModel } from "../../src/provider-channel/types"
import { serializeProviderReply } from "../../src/provider-channel/protocol-replies"
import { createProviderProxyGrant, PROVIDER_PROXY_HOST, PROVIDER_PROXY_ID, proxyProviderRequest } from "../../src/provider-egress"

const secret = "R1_7A_UPSTREAM_" + crypto.randomUUID()
const marker = "R1_7A_STREAM_OK"
const host = "http://127.0.0.1:4001"
const headers = { authorization: "Bearer " + process.env.CONTROL_TOKEN, "content-type": "application/json" }
const provider = { providerID: PROVIDER_PROXY_ID, id: channelModel }
let stage = "boot"
let calls = 0
const release = Promise.withResolvers<void>()

async function synthetic(request: Request) {
  if (request.url !== "https://api.openai.com/v1/chat/completions" || request.method !== "POST" ||
    request.headers.get("authorization") !== "Bearer " + secret || request.redirect !== "manual") throw new Error()
  const text = await request.text()
  if (text.includes(secret)) throw new Error()
  const { stream, model } = JSON.parse(text)
  if (model !== channelModel || typeof stream !== "boolean") throw new Error()
  if (++calls > 3) throw new Error(secret) // fixed upstream outage after the positive controls
  if (calls === 1) await release.promise
  return serializeProviderReply({
    id: "chatcmpl-boundary", kind: "chat", alias: model, status: "completed", background: false, store: false,
    created: 1, result: { content: marker, finishReason: "stop" },
  }, stream)
}

async function control(path: string, payload?: object) {
  const response = await fetch(host + path, {
    headers, method: payload ? "POST" : "GET", body: payload && JSON.stringify(payload),
    redirect: "error", signal: AbortSignal.timeout(45_000),
  })
  if (!response.ok) throw new Error()
  return response
}

async function completion() {
  const client = OpenCode.make({ baseUrl: host + "/opencode", headers })
  const id = "msg_fixture463image"
  const { id: sessionID } = await client.session.create({ location: { directory: "/workspace" }, title: "Boundary fixture", model: provider })
  assert.deepEqual(await client.session.context({ sessionID }), [])
  const ack = await client.session.prompt({ sessionID, id, text: "Return the qualification marker.", delivery: "queue" })
  assert.equal(ack.id, id)
  const deadline = Date.now() + 20_000
  while (!calls) {
    if (Date.now() >= deadline) throw new Error()
    await Bun.sleep(25)
  }
  const prefix = await drop(client, sessionID)
  const cursor = prefix.at(-1)?.durable.seq
  assert.ok(cursor)
  release.resolve()
  await client.session.wait({ sessionID }, { signal: AbortSignal.timeout(25_000) })
  const resumed = [...prefix, ...await snapshot(client, sessionID, cursor)]
  const sequence = checkLog(resumed, { sessionID, id, scenario: "replay" })
  assert.deepEqual(resumed, await snapshot(client, sessionID))
  const history = await client.session.context({ sessionID }) as MessageInfo[]
  assert.ok(history[0])
  assert.ok(history[1])
  assert.ok(sequence[cursor])
  assert.equal(history[0].id, id)
  assert.equal(history[1].id, sequence[cursor].assistantMessageID)
  if (!isSettled(history) || latestAssistantReply(history) !== marker || JSON.stringify(history).includes(secret) || calls !== 1) throw new Error()
  console.log(`Native replay ${id}: ${cursor}->${sequence.at(-1)?.seq}, one acceptance, identical cold suffix, execution.succeeded`)
}

async function verifyArchive(token: string) {
  stage = "checkpoint"
  const archive = await control("/state-checkpoint")
  const clear = gunzipSync(await archive.arrayBuffer(), { maxOutputLength: 64 * 1024 * 1024 })
  if (!clear.includes(token) || !clear.includes(PROVIDER_PROXY_HOST) || clear.includes("R1_7A_UPSTREAM_")) throw new Error()
}

async function proof() {
  const { token, scope } = await createProviderProxyGrant("synthetic-image", channelModel)
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 80,
    fetch: request => proxyProviderRequest(request, scope, { credential: async () => secret, fetch: synthetic }),
  })
  try {
    stage = "configure"
    const config = await (await control("/configure", {
      model: PROVIDER_PROXY_ID + "/" + channelModel, brokerToken: token,
    })).json<{ broker?: string }>()
    if (config.broker !== "v1") throw new Error()
    stage = "start"
    const proof = await (await control("/start", {})).json<{ ok?: boolean; eventPersistence?: boolean; accountingPolicy?: string; opencodeGeneration?: string }>()
    if (!proof.ok || !proof.eventPersistence || proof.accountingPolicy !== ACCOUNTING_POLICY_ID || !proof.opencodeGeneration) throw new Error()
    stage = "stream"
    await completion()
    stage = "probe"
    await Bun.write("/tmp/ready", "ready")
    const deadline = Date.now() + 40_000
    while (!await Bun.file("/tmp/probed").exists()) {
      if (Date.now() > deadline) throw new Error()
      await Bun.sleep(100)
    }
    if (calls !== 4) throw new Error()
    await verifyArchive(token)
    console.log("Controller v1, one native completion, three synthetic replies, redacted outage and account archive passed")
  } finally {
    release.resolve()
    await server.stop(true)
  }
}

const deadline = setTimeout(() => process.exit(1), 150_000)
await proof().catch(() => {
  console.error("Native broker boundary failed during " + stage)
  process.exitCode = 1
}).finally(() => clearTimeout(deadline))
