import { strict as assert } from "node:assert"
import { capture, freezeChecker, type independentChecker, requireCoverage, type RetainedSourceEvidence, type SourceReviewPlan } from "./check"
import { join } from "node:path"
import { startRuntime } from "../../integrations/harness/objective-execution-runtime"
import { z } from "zod"
import { checkout, seed } from "../../integrations/harness/objective-git"
import { orders, pilot } from "../../integrations/harness/objective-spec"
import { brokerConfig } from "../../src/provider-proxy-config"
import { PROVIDER_PROXY_ID, PROVIDER_PROXY_PATH } from "../../src/provider-egress"
import { channelModel } from "../../src/provider-channel/types"
import { parseWorkspaceRepositoryReceipt } from "../../src/workspace-repository"
import { sourceCheckpointSHA256 } from "../../src/workspace-source-checkpoint"
import { captureWorkspaceSource } from "../../workspace-source-checkpoint"

export interface Launch extends SourceReviewPlan {
  mode: "complete" | "failed" | "stop" | "late" | "settling" | "unknown"
  sessionID: string
  token: string
}

export interface WireEvidence {
  snapshot: RetainedSourceEvidence["snapshot"]
  patch: string
  historical: boolean
}

function transport(token: string) {
  let requests = 0
  let waiting = false
  let event = Promise.withResolvers<string>()
  let reply = Promise.withResolvers<Response>()
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, maxRequestBodySize: 256 * 1024, idleTimeout: 60,
    async fetch(request) {
      if (request.method !== "POST" || new URL(request.url).pathname !== PROVIDER_PROXY_PATH ||
          request.headers.get("authorization") !== "Bearer " + token) return new Response(null, { status: 403 })
      requests++
      if (waiting || requests > 3) return new Response(null, { status: 409 })
      waiting = true
      event.resolve(await request.text())
      return reply.promise
    },
  })
  const config = brokerConfig(PROVIDER_PROXY_ID + "/" + channelModel, token)
  const proxy = config?.providers[PROVIDER_PROXY_ID]
  if (!proxy) throw new Error("Missing private model")
  proxy.settings.baseURL = "http://127.0.0.1:" + server.port + "/v1"
  return {
    config,
    count: () => requests,
    next() { return event.promise },
    respond(text: string) {
      waiting = false
      const previous = reply
      reply = Promise.withResolvers<Response>()
      event = Promise.withResolvers<string>()
      previous.resolve(new Response(text, { headers: { "content-type": "text/event-stream" } }))
    },
    close() {
      reply.resolve(new Response(null, { status: 403 }))
      return server.stop(true)
    },
  }
}

export async function launch(scratch: string, input: Launch, reviewer: Awaited<ReturnType<typeof independentChecker>>) {
  requireCoverage(input)
  const root = join(scratch, "checkout")
  const source = join(scratch, "source")
  const home = join(scratch, "runtime")
  assert.equal(await seed(source), pilot.expectedBaseCommit)
  await checkout(root, source, input.branch)
  const binding = parseWorkspaceRepositoryReceipt(input.repository)
  assert.equal(binding.repository, pilot.repository)
  assert.equal(binding.baseBranch, pilot.baseBranch)
  assert.equal(binding.workingBranch, input.branch)
  assert.equal(binding.baseCommit, pilot.expectedBaseCommit)
  assert.equal(binding.expectedBaseCommit, pilot.expectedBaseCommit)
  assert.match(input.approvalSHA256, /^[0-9a-f]{64}$/)
  assert(Number.isSafeInteger(input.objectiveRevision) && input.objectiveRevision > 0)
  assert.equal(reviewer.pin.checker, await freezeChecker(), "Checker changed before launch")
  const wire = transport(input.token)
  const run = (signal?: AbortSignal) => startRuntime({ home, root, config: wire.config, signal })
  const killed = new AbortController()
  const runtime = await run(killed.signal).catch(async error => { await wire.close(); throw error })
  const close = async () => { await runtime.close(); await wire.close() }
  try {
    const { client } = runtime
    const { id: sessionID } = await client.session.create({ id: input.sessionID, location: { directory: root }, title: "Synthetic recovery" })
    assert.equal(sessionID, input.sessionID)
    await client.session.switchModel({ sessionID, model: { providerID: PROVIDER_PROXY_ID, id: channelModel } })
    const messageID = "msg_" + input.turnID
    const ack = await client.session.prompt({ sessionID, text: orders.contract.goal, id: messageID, delivery: "queue" })
    assert.equal(ack.id, messageID)
    const next = async () => ({ sessionID, body: await wire.next() })
    let pending: { initial: Awaited<ReturnType<typeof capture>>; completed: boolean; captured: Uint8Array<ArrayBuffer> } | undefined
    return {
      close, next, async reply(text: string) { wire.respond(text); return next() },
      async finish(text: string) {
        const initial = await capture(root, input.branch)
        if (input.mode === "complete" || input.mode === "failed") {
          wire.respond(text)
          await client.session.wait({ sessionID })
        } else killed.abort()
        await runtime.close()
        const cold = await run()
        const completed = await verifyLog(cold.client, input, messageID).finally(cold.close)
        const captured = await captureWorkspaceSource({ workspace: root, workspaceRepository: binding })
        const sha256 = await sourceCheckpointSHA256(captured)
        pending = { initial, completed, captured }
        return { capture: { patch: Buffer.from(captured).toString("base64"), sha256 } }
      },
      async sign(evidence: WireEvidence) {
        if (!pending) throw new Error("Missing captured source")
        const patch = Uint8Array.from(Buffer.from(evidence.patch, "base64"))
        assert.equal(Buffer.from(patch).toString("base64"), evidence.patch, "Invalid source encoding")
        const proof = await reviewer.inspect({
          scratch, plan: input, initial: pending.initial, completed: pending.completed,
          captured: pending.captured, evidence: { snapshot: evidence.snapshot, patch, historical: evidence.historical },
        })
        return { requests: wire.count(), edits: 1, restarted: true, completed: pending.completed, ...proof }
      },
    }
  } catch (error) { await close(); throw error }
}

const event = z.object({
  type: z.string(), durable: z.object({ aggregateID: z.string() }),
  data: z.object({ sessionID: z.string(), id: z.string().optional(), inboxID: z.string().optional(),
    name: z.string().optional(), input: z.unknown().optional() }),
})

async function verifyLog(client: Awaited<ReturnType<typeof startRuntime>>["client"], run: Launch, messageID: string) {
  const events: z.infer<typeof event>[] = []
  for await (const item of await client.experimental.session.log({ sessionID: run.sessionID, after: 0, follow: false })) {
    if (item.type === "log.synced") break
    const parsed = event.parse(item)
    assert.equal(parsed.durable.aggregateID, run.sessionID)
    assert.equal(parsed.data.sessionID, run.sessionID)
    events.push(parsed)
    assert(events.length <= 128)
  }
  const named = (name: string) => events.filter(e => e.type === "session." + name).map(e => e.data)
  assert.deepEqual(named("inbox.enqueued").map(e => e.inboxID), [messageID])
  assert.deepEqual(named("inbox.delivered").map(e => e.inboxID), [messageID])
  assert.deepEqual(named("tool.input.started").map(e => e.name), ["read", "patch"])
  const ids = ["read_contract", "patch_contract"]
  assert.deepEqual(named("tool.called").map(e => e.id), ids)
  assert.deepEqual(named("tool.success").map(e => e.id), ids)
  assert.deepEqual(named("tool.called")[0]?.input, { path: "contract.json" })
  const applied = z.object({ patchText: z.string() }).parse(named("tool.called")[1]?.input)
  assert.deepEqual(applied.patchText.split("\n"), [
    "*** Begin Patch", "*** Update File: contract.json", "@@", '-{"unit":"cent","scale":100}',
    run.mode === "failed" ? '+{"unit":"mill","scale":999}' : '+{"unit":"mill","scale":1000}', "*** End Patch",
  ])
  assert.equal(named("execution.started").length, 1)
  const completed = named("execution.succeeded").length
  assert.equal(completed, run.mode === "complete" || run.mode === "failed" ? 1 : 0)
  return completed === 1
}
