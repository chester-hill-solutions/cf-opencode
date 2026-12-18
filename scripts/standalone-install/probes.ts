import { strict as assert } from "node:assert"
import { get, request as httpRequest, type IncomingMessage } from "node:http"
import { createConnection } from "node:net"
import { fixtureConversationKey, type FixtureProfile } from "./fixture"

export const loopbackAddress = "127.0.0.1:8787"
export const loopbackOrigin = "http://" + loopbackAddress
const authority = { host: "127.0.0.1", port: 8787 }

export function health(headers: Record<string, string>) {
  return new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
    const request = get(loopbackOrigin + "/health", {
      agent: false, headers, signal: AbortSignal.timeout(2000),
    }, response => {
      let body = ""
      response.setEncoding("utf8")
      response.on("data", chunk => { body += chunk })
      response.on("error", reject)
      response.on("end", () => resolve({ status: response.statusCode, body }))
    })
    request.on("error", reject)
  })
}

interface Probe { status: number; contentType: string; response: IncomingMessage }

function send(path: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  const { method = "GET", headers = {}, body } = options
  return new Promise<Probe>((resolve, reject) => {
    const request = httpRequest({ ...authority, path, method, headers, agent: false }, response => {
      resolve({ status: response.statusCode ?? 0, contentType: String(response.headers["content-type"] ?? ""), response })
    })
    request.on("error", reject)
    request.setTimeout(3000, () => request.destroy(new Error("Probe timed out")))
    request.end(body)
  })
}

function collect(response: IncomingMessage) {
  return new Promise<string>((resolve, reject) => {
    let body = ""
    response.setEncoding("utf8")
    response.on("data", chunk => { body += chunk })
    response.on("error", reject)
    response.on("end", () => resolve(body))
  })
}

function firstFrame(response: IncomingMessage, ms = 2000) {
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => { response.destroy(); reject(new Error("No SSE frame within " + ms + "ms")) }, ms)
    response.once("data", (chunk: Buffer) => { clearTimeout(timer); resolve(chunk.toString("utf8")) })
    response.once("end", () => { clearTimeout(timer); reject(new Error("SSE ended before a frame")) })
    response.once("error", error => { clearTimeout(timer); reject(error) })
  })
}

export function listenerOpen(timeoutMs = 1000) {
  return new Promise<boolean>((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port: 8787 })
    let settled = false
    const finish = (open: boolean) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(open)
    }
    const fail = (error: Error) => {
      if (settled) return
      settled = true
      socket.destroy()
      reject(error)
    }
    socket.setTimeout(timeoutMs, () => fail(new Error("Timed out probing 127.0.0.1:8787")))
    socket.once("connect", () => finish(true))
    socket.once("error", error => {
      if ((error as NodeJS.ErrnoException).code === "ECONNREFUSED") finish(false)
      else fail(error)
    })
  })
}

export async function portClosed() {
  try { await health({}) }
  catch { return }
  throw new Error("Listener still reachable after stop")
}

export async function refusals(profile: FixtureProfile) {
  const path = "/api/conversations/" + encodeURIComponent(fixtureConversationKey())
  const reader = { authorization: "Bearer " + profile.readerToken }
  const developer = { authorization: "Bearer " + profile.developerToken, "content-type": "application/json" }
  for (const header of ["forwarded", "x-forwarded-for", "x-real-ip", "cf-connecting-ip", "origin", "host"]) {
    assert.equal((await health({ [header]: "untrusted.invalid" })).status, 403)
  }
  assert.deepEqual(await health({ origin: loopbackOrigin }), { status: 200, body: "ok" })
  const unauthorized = await send(path + "/events")
  assert.equal(unauthorized.status, 401)
  assert.ok(!unauthorized.contentType.includes("event-stream"), "Unauthenticated request opened a stream")
  assert.deepEqual(JSON.parse(await collect(unauthorized.response)), { error: "access denied" })
  const wrongBearer = await send(path + "/events", { headers: { authorization: "Bearer " + "x".repeat(43) } })
  assert.equal(wrongBearer.status, 401)
  assert.deepEqual(JSON.parse(await collect(wrongBearer.response)), { error: "access denied" })
  const writerOnly = await send(path + "/messages", {
    method: "POST", headers: { ...reader, "content-type": "application/json" },
    body: JSON.stringify({ text: "synthetic prompt", idempotencyKey: "fixture" }),
  })
  assert.equal(writerOnly.status, 403)
  assert.deepEqual(JSON.parse(await collect(writerOnly.response)), { error: "access denied" })
  const unknown = await send("/api/conversations/" + encodeURIComponent("tenant:other:agent:default:portable:session") + "/events", { headers: reader })
  assert.equal(unknown.status, 404)
  await collect(unknown.response)
  return { path, reader, developer }
}

export async function submit(path: string, developer: Record<string, string>) {
  const probe = await send(path + "/messages", {
    method: "POST", headers: developer,
    body: JSON.stringify({ text: "synthetic prompt", idempotencyKey: "fixture" }),
  })
  assert.equal(probe.status, 200)
  const receipt = JSON.parse(await collect(probe.response)) as { ok: boolean; turn: { id: string; state: string } }
  assert.equal(receipt.ok, true)
  assert.equal(receipt.turn.state, "running")
  return receipt.turn.id
}

export async function stream(path: string, reader: Record<string, string>) {
  const probe = await send(path + "/events", { headers: reader })
  assert.equal(probe.status, 200)
  assert.equal(probe.contentType, "text/event-stream")
  const frame = await firstFrame(probe.response)
  assert.match(frame, /: connected/)
  probe.response.destroy()
  await new Promise(resolve => setTimeout(resolve, 100))
}

export async function retained(path: string, reader: Record<string, string>, turnID: string) {
  const probe = await send(path + "/turns/" + encodeURIComponent(turnID), { headers: reader })
  assert.equal(probe.status, 200)
  const body = JSON.parse(await collect(probe.response)) as { turn: { id: string; state: string } }
  assert.equal(body.turn.id, turnID)
  assert.equal(body.turn.state, "running")
}
