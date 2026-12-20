/** Disposable, loopback-only probe. Neither the real Vault nor a provider is connected. */
import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startRuntime } from "../integrations/harness/objective-execution-runtime"
import { seed, checkout } from "../integrations/harness/objective-git"
import { pilot } from "../integrations/harness/objective-spec"
import { authorizeProviderRequest, createProviderProxyGrant, proxyProviderRequest } from "../src/provider-egress"
import { providerProxyConfig } from "../src/provider-proxy-config"
import { channelModel, type ProviderResult } from "../src/provider-channel/types"
import { normalizeProviderRequest, serializeProviderReply } from "../src/provider-channel/protocol"

const endpoint = "http://provider.aboiteau/v1/chat/completions"
const marker = "synthetic-credential-" + crypto.randomUUID()
const path = "contract.json"
const original = '{"unit":"cent","scale":100}'
const edited = '{"unit":"mill","scale":1000}'

function result(step: number): ProviderResult {
  if (step === 3) return { content: "Complete", finishReason: "stop" }
  const read = step === 1
  const patchText = ["*** Begin Patch", "*** Update File: " + path, "@@", "-" + original, "+" + edited, "*** End Patch"].join("\n")
  const args = read ? { path } : { patchText }
  const fn = { name: read ? "read" : "patch", arguments: JSON.stringify(args) }
  return { content: null, finishReason: "tool_calls", toolCalls: [{ id: "step_" + step, type: "function", function: fn }] }
}

function assertClean(value: string | Buffer) {
  if (value.includes(marker)) throw new Error("Synthetic provider marker escaped its boundary")
}

async function verifyHistory(client: Awaited<ReturnType<typeof startRuntime>>["client"], sessionID: string) {
  const tools: string[] = []
  let completed = 0
  for await (const row of await client.experimental.session.log({ sessionID, after: 0, follow: false })) {
    if (row.type === "log.synced") break
    assertClean(JSON.stringify(row))
    if (row.type === "session.tool.success") tools.push(row.data.id)
    if (row.type === "session.execution.succeeded") completed++
  }
  expect(completed).toBe(1)
  expect(tools).toEqual(["step_1", "step_2"])
}

async function fakeUpstream(outbound: Request, step: number) {
  if (outbound.url !== "https://api.openai.com/v1/chat/completions" ||
    outbound.headers.get("authorization") !== "Bearer " + marker) throw new Error("Unexpected provider binding")
  const raw = await outbound.text()
  assertClean(raw)
  const input = JSON.parse(raw)
  if (input.model !== channelModel || input.store !== false) throw new Error("Unexpected model parameters")
  const names = input.tools.map((row: { function: { name: string } }) => row.function.name)
  if (!names.includes("read") || !names.includes("patch")) throw new Error("Missing repository tools")
  if (step === 2 && !raw.includes("cent")) throw new Error("Missing repository read")
  return serializeProviderReply({
    kind: "chat", id: "chatcmpl-local-" + step, alias: channelModel, created: 1,
    status: "completed", store: false, background: false, result: result(step),
  }, true)
}

async function listener() {
  const { token, scope } = await createProviderProxyGrant("synthetic-repository", channelModel)
  let count = 0, sends = 0
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, maxRequestBodySize: 65536,
    async fetch(request) {
      if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/chat/completions") return new Response(null, { status: 404 })
      const headers = new Headers(request.headers)
      headers.delete("host")
      const body = await authorizeProviderRequest(new Request(endpoint, { method: request.method, headers, body: request.body }), scope)
      if (body instanceof Response) return body
      const input = normalizeProviderRequest("chat", body, { mode: "model", alias: channelModel })
      if (input instanceof Response) return input
      const step = ++count
      if (!input.upstream || !input.stream || step > 3) return new Response(null, { status: 403 })
      return proxyProviderRequest(new Request(endpoint, {
        method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: JSON.stringify(input.upstream),
      }), scope, { credential: async () => marker, fetch: request => { sends++; return fakeUpstream(request, step) } })
    },
  })
  const config = providerProxyConfig(channelModel, token)
  const settings = config.providers["aboiteau-proxy"]?.settings
  if (!settings) throw new Error("Missing scoped configuration")
  settings.baseURL = "http://127.0.0.1:" + server.port + "/v1"
  const reject = async (key: string, model: string) => {
    const response = await fetch(settings.baseURL + "/chat/completions", {
      method: "POST", headers: { authorization: "Bearer " + key, "content-type": "application/json" },
      body: JSON.stringify({ model, stream: true, messages: [{ role: "user", content: "synthetic" }] }),
    })
    assertClean(await response.text())
    return response.status
  }
  async function verifyRefusals() {
    const other = await createProviderProxyGrant("other-repository", channelModel)
    expect(await reject(other.token, channelModel)).toBe(401)
    expect(await reject(token, "wrong-model")).toBe(403)
    const expiry = scope.expiresAt
    scope.expiresAt = Date.now() - 1
    try { expect(await reject(token, channelModel)).toBe(403) } finally { scope.expiresAt = expiry }
    expect(sends).toBe(0)
  }
  let stopping: Promise<void> | undefined
  return { config, verifyRefusals, stop: () => stopping ??= server.stop(true), calls: () => sends }
}

async function verifyStopped(client: Awaited<ReturnType<typeof startRuntime>>["client"], root: string, signal: AbortSignal) {
  const offline = await client.session.create({ location: { directory: root }, title: "Stopped repository broker",
    model: { providerID: "aboiteau-proxy", id: channelModel } })
  await client.session.prompt({ sessionID: offline.id, text: "Read the contract.", delivery: "queue" })
  let refused = false
  for await (const event of client.experimental.session.log({ sessionID: offline.id, after: 0, follow: true }, { signal })) {
    assertClean(JSON.stringify(event))
    expect(["session.step.first-token", "session.tool.success", "session.execution.succeeded"]).not.toContain(event.type)
    if (event.type === "session.retry.scheduled" || event.type === "session.execution.failed") {
      refused = true
      break
    }
  }
  expect(refused).toBe(true)
}

async function run(directory: string) {
  const source = join(directory, "source")
  const root = join(directory, "checkout")
  const home = join(directory, "home")
  if (await seed(source) !== pilot.expectedBaseCommit) throw new Error("Unexpected repository")
  await checkout(root, source, "aboiteau/broker/contract")
  const local = await listener()
  try {
    await local.verifyRefusals()
    assertClean(JSON.stringify(local.config))
    const signal = AbortSignal.timeout(40_000)
    const runtime = await startRuntime({ home, root, config: local.config, signal })
    try {
      const { client } = runtime
      const { id: sessionID } = await client.session.create({ location: { directory: root }, title: "Synthetic repository broker" })
      await client.session.switchModel({ sessionID, model: { providerID: "aboiteau-proxy", id: channelModel } })
      await client.session.prompt({ sessionID, text: "Change the contract to mills.", delivery: "queue" })
      await client.session.wait({ sessionID }, { signal })
      await verifyHistory(client, sessionID)
      expect(local.calls()).toBe(3)
      await local.stop()
      await verifyStopped(client, root, signal)
    } finally { await runtime.close() }
    expect(local.calls()).toBe(3)
    expect(await readFile(join(root, path), "utf8")).toBe(edited + "\n")
    const archive = Bun.spawnSync(["tar", "-cf", "-", "-C", directory, "checkout", "home"], {
      env: { PATH: "/usr/bin:/bin" }, stdin: "ignore", stdout: "pipe", stderr: "ignore",
    })
    if (archive.exitCode !== 0 || !archive.stdout.includes(edited) || !archive.stdout.includes("home/")) throw new Error("Archive unavailable")
    expect(archive.stdout.includes(marker)).toBe(false)
    console.log("Repository broker loopback: rejects 0 sends; read/patch/finish 3; stopped broker no completion or additional send")
  } finally { await local.stop() }
}

test("the scoped OpenCode model reads and patches a pinned checkout without persisting the upstream marker", async () => {
  const directory = await mkdtemp(join(tmpdir(), "repository-broker-"))
  try { await run(directory) } finally { await rm(directory, { recursive: true, force: true }) }
}, 60_000)
