import { strict as assert } from "node:assert"
import { RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_SECONDS } from "../../src/rate-limit"
import { fixtureConversationKey, type FixtureProfile } from "./fixture"
import { tlsOrigin } from "./tls"
import { openTlsStream, plainHttpStatus, tcpOpen, tlsRequest, type TlsResponse } from "./tls-probes"

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

function sleep(ms: number) {
  return new Promise<void>(done => setTimeout(done, ms))
}

async function assertUntrustedRejected() {
  let accepted = false
  try { await tlsRequest({ path: "/health" }); accepted = true }
  catch (error) {
    if (!/certificate|verify|self.signed|unable/i.test(message(error))) throw error
  }
  if (accepted) throw new Error("TLS listener accepted a client without the offline CA")
}

function emptyRefusal(response: TlsResponse, label: string) {
  assert.equal(response.status, 403, label + " status")
  assert.equal(response.body, "", label + " must be refused by Caddy before the adapter")
}

export async function probeRefusals(ca: string) {
  await assertUntrustedRejected()
  const plain = await plainHttpStatus()
  assert.equal(plain.status, 400, "plain HTTP on the TLS port must not serve or redirect")
  assert.equal(plain.location, undefined, "TLS port must not send a redirect")
  const exact = await tlsRequest({ path: "/health", headers: { origin: tlsOrigin }, ca })
  assert.deepEqual({ status: exact.status, body: exact.body }, { status: 200, body: "ok" })
  const absent = await tlsRequest({ path: "/health", ca })
  assert.deepEqual({ status: absent.status, body: absent.body }, { status: 200, body: "ok" })
  for (const origin of ["https://evil.invalid", "http://localhost:8443", "https://localhost:8443/"]) {
    emptyRefusal(await tlsRequest({ path: "/health", headers: { origin }, ca }), "foreign Origin " + origin)
  }
  const claims: [string, string][] = [
    ["forwarded", "for=198.51.100.7"], ["x-forwarded-for", "198.51.100.7"],
    ["x-real-ip", "198.51.100.7"], ["cf-connecting-ip", "198.51.100.7"],
  ]
  for (const [header, value] of claims) {
    emptyRefusal(await tlsRequest({ path: "/health", headers: { origin: tlsOrigin, [header]: value }, ca }), "address claim " + header)
  }
  const conversation = "/api/conversations/" + encodeURIComponent(fixtureConversationKey())
  const unauthorized = await tlsRequest({ path: conversation + "/events", headers: { origin: tlsOrigin }, ca })
  assert.equal(unauthorized.status, 401)
  assert.ok(!String(unauthorized.headers["content-type"] ?? "").includes("event-stream"))
  assert.deepEqual(JSON.parse(unauthorized.body), { error: "access denied" })
  assert.equal(await tcpOpen(2019), false, "Caddy admin endpoint must be disabled")
}

export async function probeAcceptedWorkAndRateLimit(ca: string, profile: FixtureProfile) {
  const conversation = "/api/conversations/" + encodeURIComponent(fixtureConversationKey())
  const developer = { authorization: "Bearer " + profile.developerToken, "content-type": "application/json" }
  const reader = { authorization: "Bearer " + profile.readerToken }
  const submit = await tlsRequest({
    path: conversation + "/messages", method: "POST", headers: { ...developer, origin: tlsOrigin }, ca,
    body: JSON.stringify({ text: "synthetic prompt", idempotencyKey: "tls-rehearsal" }),
  })
  assert.equal(submit.status, 200)
  const receipt = JSON.parse(submit.body) as { ok: boolean; turn: { id: string; state: string } }
  assert.equal(receipt.ok, true)
  assert.equal(receipt.turn.state, "running")
  const turnPath = conversation + "/turns/" + encodeURIComponent(receipt.turn.id)
  const retained = await tlsRequest({ path: turnPath, headers: reader, ca })
  assert.equal(retained.status, 200)
  assert.equal((JSON.parse(retained.body) as { turn: { id: string; state: string } }).turn.state, "running")
  let successes = 0
  let limited: TlsResponse | undefined
  for (let i = 0; i < RATE_LIMIT_MAX; i++) {
    const response = await tlsRequest({ path: turnPath, headers: { authorization: developer.authorization }, ca })
    if (response.status === 200) { successes++; continue }
    limited = response
    break
  }
  assert.equal(successes, RATE_LIMIT_MAX - 1, "adapter should allow 60 requests per credential including the submit")
  assert.ok(limited, "adapter rate limit did not trigger through the proxy")
  assert.equal(limited.status, 429)
  assert.equal(limited.headers["ratelimit-limit"], String(RATE_LIMIT_MAX))
  assert.equal(limited.headers["ratelimit-remaining"], "0")
  assert.equal(limited.headers["retry-after"], String(RATE_LIMIT_WINDOW_SECONDS))
  assert.equal((JSON.parse(limited.body) as { error: { code: string } }).error.code, "RATE_LIMITED")
  const separate = await tlsRequest({ path: turnPath, headers: reader, ca })
  assert.equal(separate.status, 200, "rate limit must be scoped to the credential, not the proxy client address")
  return { conversation, turnID: receipt.turn.id, reader }
}

export const minimumHeartbeatMs = 10_000
export const maximumHeartbeatMs = 20_000
const heartbeatWaitMs = maximumHeartbeatMs + 2000

/** Bun's default 10s idle timeout would cut the 15s heartbeat; enforce arrival near the cadence. */
export function heartbeatTimingFindings(heartbeatMs: number): string[] {
  if (!Number.isFinite(heartbeatMs)) return ["heartbeat arrival time was not finite"]
  if (heartbeatMs < minimumHeartbeatMs) {
    return ["heartbeat arrived at " + heartbeatMs + "ms, before the default 10s idle cutoff window"]
  }
  if (heartbeatMs > maximumHeartbeatMs) {
    return ["heartbeat arrived at " + heartbeatMs + "ms, outside the expected 15s cadence window"]
  }
  return []
}

export async function probeStreaming(ca: string, conversation: string, turnID: string, reader: Record<string, string>) {
  const started = Date.now()
  const stream = await openTlsStream({ ca, path: conversation + "/events", headers: { ...reader, origin: tlsOrigin } })
  let heartbeatMs = 0
  try {
    assert.equal(stream.status, 200)
    assert.equal(stream.contentType, "text/event-stream")
    assert.match(await stream.waitFor(/: connected/, 3000), /: connected/)
    const heartbeat = await stream.waitFor(/: heartbeat/, heartbeatWaitMs)
    heartbeatMs = Date.now() - started
    assert.match(heartbeat, /: heartbeat/)
    const findings = heartbeatTimingFindings(heartbeatMs)
    if (findings.length > 0) throw new Error(findings.join("; "))
    stream.close()
    await sleep(150)
  } finally { stream.close() }
  const turn = await tlsRequest({
    path: conversation + "/turns/" + encodeURIComponent(turnID), headers: reader, ca,
  })
  assert.equal(turn.status, 200)
  assert.equal((JSON.parse(turn.body) as { turn: { state: string } }).turn.state, "running")
  return { heartbeatMs, disconnect: "turn-retained" }
}

export async function probeLogLeakage(ca: string, marker: string) {
  const response = await tlsRequest({ path: "/probe-" + marker + "?secret=" + marker, ca })
  assert.equal(response.status, 404)
}

const startupLogMessages = [
  "using config from file",
  "adapted config to JSON",
  "redirected default logger",
] as const

export interface CaddyLogClassification {
  status: "startup-only-discard" | "unexpected"
  reason?: string
}

function parseLogLine(line: string) {
  try {
    const parsed: unknown = JSON.parse(line)
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return parsed as Record<string, unknown>
  } catch { /* non-JSON output */ }
  return undefined
}

function startupLogFinding(record: Record<string, unknown>, expected: string) {
  if (record.msg !== expected) return "unexpected startup message"
  if (record.msg === "redirected default logger" && (record.from !== "stderr" || record.to !== "discard")) {
    return "default logger was not discarded"
  }
  return undefined
}

const shutdownLogMessages = new Set([
  "shutting down apps, then terminating",
  "servers shutting down; grace period initiated",
  "servers shutting down with eternal grace period",
  "exiting; bypassing further shutdown reloads",
  "shutting down admin server",
])

function startupLogsFinding(lines: string[]) {
  if (lines.length < startupLogMessages.length) return "unexpected log line count: " + lines.length
  for (let index = 0; index < startupLogMessages.length; index++) {
    const record = parseLogLine(lines[index] ?? "")
    if (!record) return "non-JSON or non-object output"
    const finding = startupLogFinding(record, startupLogMessages[index] ?? "")
    if (finding) return finding
  }
  return undefined
}

function shutdownLogsFinding(lines: string[]) {
  for (let index = startupLogMessages.length; index < lines.length; index++) {
    const record = parseLogLine(lines[index] ?? "")
    if (!record) return "non-JSON or non-object output"
    if (record.level !== "info" || typeof record.msg !== "string" || !shutdownLogMessages.has(record.msg)) {
      return "unexpected extra log line " + (index + 1) + ": " + String(record.msg ?? "unknown").slice(0, 80)
    }
  }
  return undefined
}

export function classifyCaddyLogs(logs: string): CaddyLogClassification {
  const lines = logs.split("\n").map(line => line.trim()).filter(Boolean)
  const reason = startupLogsFinding(lines) ?? shutdownLogsFinding(lines)
  return reason ? { status: "unexpected", reason } : { status: "startup-only-discard" }
}
