#!/usr/bin/env bun
/**
 * Measurement client for a deployed harness.
 *
 *   HARNESS_URL=https://cf-opencode.<account>.workers.dev \
 *   API_TOKEN=… bun run bench/measure.ts [conversation]
 *
 * Measures Worker overhead (/health), SSE connect, and a full turn
 * (message → first assistant event → settled). Turn numbers include model
 * latency and cold start; the overhead metrics are the harness's own cost.
 */

const base = process.env.HARNESS_URL
const token = process.env.API_TOKEN
const key = process.argv[2] ?? "bench"
const skipTurn = process.env.BENCH_TURN === "0"

const headers = { authorization: `Bearer ${token}` }

export function stats(samples: number[]) {
  if (!samples.length) throw new Error("no samples")
  const sorted = [...samples].sort((a, b) => a - b)
  // Keep the existing empirical quantile convention. Small samples can land on max.
  function at(q: number) {
    const value = sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]
    if (value === undefined) throw new Error("missing sample")
    return value
  }
  return { n: sorted.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), min: at(0), max: at(1) }
}

const ms = (value: number) => `${value.toFixed(1)} ms`

export function turnCount(raw: string | undefined, conversation?: string) {
  if (raw === undefined) return 1
  if (!/^(?:[1-9]\d?|100)$/.test(raw)) throw new Error("BENCH_TURNS must be an integer from 1 to 100")
  if (Number(raw) > 1 && !conversation?.trim()) throw new Error("Repeated turns require an explicit isolated conversation key")
  return Number(raw)
}

async function bounded<T>(label: string, timeoutMs: number, run: (signal: AbortSignal) => Promise<T>) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await run(controller.signal)
  } catch (error) {
    if (controller.signal.aborted) throw new Error(`${label} timed out after ${timeoutMs} ms`)
    throw error
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}

async function healthSamples(count = 50): Promise<number[]> {
  const samples: number[] = []
  for (let i = 0; i < count; i++) {
    samples.push(await bounded("/health", 30_000, async (signal) => {
      const start = performance.now()
      const res = await fetch(`${base}/health`, { signal })
      if (!res.ok) throw new Error(`/health ${res.status}`)
      return performance.now() - start
    }))
  }
  return samples
}

interface Client {
  url: string
  headers: Record<string, string>
  fetcher: (input: string, init: RequestInit) => Promise<Response>
  now: () => number
}

async function* frames(body: ReadableStream<Uint8Array>, now: Client["now"]) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      const at = now()
      buffer = (buffer + decoder.decode(value, { stream: true })).replaceAll("\r\n", "\n")
      let index: number
      while ((index = buffer.indexOf("\n\n")) >= 0) {
        const frame = buffer.slice(0, index)
        buffer = buffer.slice(index + 2)
        yield { frame, at }
      }
    }
  } finally {
    void reader.cancel().catch(() => {})
  }
}

async function connect(client: Client, signal: AbortSignal) {
  const start = client.now()
  const response = await client.fetcher(`${client.url}/events`, { headers: client.headers, signal })
  if (!response.ok || !response.body) throw new Error(`/events ${response.status}`)
  const stream = frames(response.body, client.now)
  // EventReplay.open sends historical frames before this marker.
  for (;;) {
    const next = await stream.next()
    if (next.done) throw new Error("stream ended before connected")
    if (next.value.frame === ": connected") return { stream, connectMs: next.value.at - start }
  }
}

async function sseConnectSamples(client: Client, count = 5) {
  const samples: number[] = []
  for (let i = 0; i < count; i++) {
    samples.push(await bounded("/events", 30_000, async (signal) => {
      const { stream, connectMs } = await connect(client, signal)
      await stream.return(undefined)
      return connectMs
    }))
  }
  return samples
}

function turnEvent(frame: string) {
  const lines = frame.split("\n")
  const kind = lines.find(line => line.startsWith("event:"))?.slice(6).trimStart()
  if (kind === "error" || kind === "reset") throw new Error(`SSE ${kind}`)
  if (kind !== "assistant" && kind !== "settled") return
  const data = lines.filter(line => line.startsWith("data:")).map(line => line.slice(5)).join("\n")
  let event: unknown
  try {
    event = data && JSON.parse(data)
  } catch {
    throw new Error("invalid SSE JSON")
  }
  return validateEvent(event, kind)
}

function hasText(event: object) {
  return "text" in event && typeof event.text === "string" && event.text.length > 0
}

function validateEvent(event: unknown, kind: "assistant" | "settled") {
  if (!event || typeof event !== "object" || !("type" in event) || event.type !== kind ||
      !("turnID" in event) || typeof event.turnID !== "string") {
    throw new Error("invalid turn event")
  }
  if (!event.turnID) throw new Error("missing turn ID")
  return { kind, id: event.turnID, hasText: hasText(event) }
}

async function observe(stream: ReturnType<typeof frames>, start: number) {
  let turnID: string | undefined
  let first: number | undefined
  let last = start
  for await (const { frame, at } of stream) {
    const event = turnEvent(frame)
    if (!event) continue
    turnID ??= event.id
    if (turnID !== event.id || at < start) throw new Error("unexpected turn activity; use an isolated conversation")
    if (event.kind === "settled") {
      if (first === undefined) throw new Error("settled without assistant text")
      return { turnID, firstTextMs: first - start, lastTextToSettledMs: at - last, settledMs: at - start }
    }
    if (event.hasText) {
      first ??= at
      last = at
    }
  }
  throw new Error("stream ended before settled")
}

export async function measureTurn(client: Client) {
  return bounded("turn", 180_000, async (signal) => {
    const { stream, connectMs } = await connect(client, signal)
    const start = client.now()
    const post = async () => {
      const response = await client.fetcher(`${client.url}/messages`, {
        method: "POST",
        redirect: "error",
        headers: { ...client.headers, "content-type": "application/json" },
        body: JSON.stringify({ text: "Reply with exactly: ok" }),
        signal,
      })
      if (!response.ok) throw new Error(`/messages ${response.status}`)
      const receipt: unknown = await response.json().catch(() => undefined)
      if (!receipt || typeof receipt !== "object" || !("turn" in receipt) || !receipt.turn ||
          typeof receipt.turn !== "object" || !("id" in receipt.turn) || typeof receipt.turn.id !== "string") {
        throw new Error("missing turn receipt")
      }
      return { id: receipt.turn.id, postMs: client.now() - start }
    }
    const [receipt, { turnID, ...marks }] = await Promise.all([post(), observe(stream, start)])
    if (receipt.id !== turnID) throw new Error("receipt and stream turn IDs differ")
    return { connectMs, postMs: receipt.postMs, ...marks }
  })
}

export interface IdleCloseMeasureOptions {
  base: string
  key: string
  headers: Record<string, string>
  samples?: number
  closeTimeoutMs?: number
  requestTimeoutMs?: number
  pollIntervalMs?: number
  fetcher?: IdleBenchmarkFetch
}

export type IdleBenchmarkFetch = (
  input: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<Response>

export interface IdleCloseSample {
  /** Includes passive polling interval and checkpoint/stop work, not just policy delay. */
  observedIdleMs: number
  warmMs: number
  coldMs: number
  coldDeltaMs: number
}

interface IdleSummary {
  p50: number
  min: number
  max: number
  p95?: number
  p99?: number
}

function idleSummary(samples: number[]): IdleSummary {
  const { n, min, max, p50, p95, p99 } = stats(samples)
  return { min, max, p50, ...(n >= 20 ? { p95 } : {}), ...(n >= 100 ? { p99 } : {}) }
}

async function readContext(
  options: IdleCloseMeasureOptions,
  fetcher: IdleBenchmarkFetch,
): Promise<{ elapsedMs: number; sessionID: string }> {
  const url = `${options.base}/api/conversations/${encodeURIComponent(options.key)}/context`
  const timeoutMs = options.requestTimeoutMs ?? 30_000
  const signal = AbortSignal.timeout(timeoutMs)
  const start = performance.now()
  let response: Response
  try {
    response = await fetcher(url, { headers: options.headers, signal })
  } catch {
    throw new Error(signal.aborted ? `context request timed out after ${timeoutMs} ms` : "context request failed")
  }
  if (response.status === 404) throw new Error("context returned 404; the isolated benchmark conversation has no existing session")
  if (!response.ok) throw new Error(`context returned ${response.status}`)

  let value: unknown
  try {
    value = await response.json()
  } catch {
    throw new Error("context returned invalid JSON")
  }
  const sessionID = value && typeof value === "object" && "sessionID" in value
    ? (value as { sessionID?: unknown }).sessionID
    : undefined
  if (typeof sessionID !== "string" || !sessionID) throw new Error("context response is missing sessionID")
  return { elapsedMs: performance.now() - start, sessionID }
}

async function readContainerRunning(
  options: IdleCloseMeasureOptions,
  fetcher: IdleBenchmarkFetch,
  signal?: AbortSignal,
): Promise<boolean> {
  const url = `${options.base}/api/conversations/${encodeURIComponent(options.key)}/debug`
  const timeoutMs = options.requestTimeoutMs ?? 30_000
  const requestSignal = signal ?? AbortSignal.timeout(timeoutMs)
  let response: Response
  try {
    response = await fetcher(url, { headers: options.headers, signal: requestSignal })
  } catch {
    throw new Error(requestSignal.aborted ? `passive debug request timed out after ${timeoutMs} ms` : "passive debug request failed")
  }
  if (!response.ok) throw new Error(`passive debug returned ${response.status}`)
  let value: unknown
  try {
    value = await response.json()
  } catch {
    throw new Error("passive debug returned invalid JSON")
  }
  const containerRunning = value && typeof value === "object" && "containerRunning" in value
    ? (value as { containerRunning?: unknown }).containerRunning
    : undefined
  if (typeof containerRunning !== "boolean") {
    throw new Error("passive debug response is missing boolean containerRunning; idle close cannot be proven")
  }
  return containerRunning
}

async function waitForContainerClose(options: IdleCloseMeasureOptions, fetcher: IdleBenchmarkFetch): Promise<void> {
  const deadline = Date.now() + (options.closeTimeoutMs ?? 120_000)
  for (;;) {
    const remainingMs = deadline - Date.now()
    if (remainingMs <= 0) {
      throw new Error(`timed out after ${options.closeTimeoutMs ?? 120_000} ms waiting for container close proof`)
    }
    let running: boolean
    try {
      running = await readContainerRunning(options, fetcher, AbortSignal.timeout(remainingMs))
    } catch (error) {
      if (Date.now() >= deadline) {
        throw new Error(`timed out after ${options.closeTimeoutMs ?? 120_000} ms waiting for container close proof`)
      }
      throw error
    }
    if (Date.now() >= deadline) {
      throw new Error(`timed out after ${options.closeTimeoutMs ?? 120_000} ms waiting for container close proof`)
    }
    if (!running) return
    await new Promise((resolve) => setTimeout(resolve, Math.min(options.pollIntervalMs ?? 1_000, Math.max(1, deadline - Date.now()))))
  }
}

/** Measure warm context and proven idle-close/cold-reopen timings without prompting. */
export async function measureIdleCloseReopen(options: IdleCloseMeasureOptions): Promise<{
  samples: IdleCloseSample[]
  warm: IdleSummary
  cold: IdleSummary
  delta: IdleSummary
}> {
  const samplesCount = options.samples ?? 3
  if (!Number.isInteger(samplesCount) || samplesCount < 1) throw new Error("idle sample count must be a positive integer")
  const fetcher = options.fetcher ?? (fetch as IdleBenchmarkFetch)
  const samples: IdleCloseSample[] = []
  let expectedSessionID: string | undefined

  for (let i = 0; i < samplesCount; i++) {
    // The first context call can start the runtime, so keep it outside timing.
    const warmup = await readContext(options, fetcher)
    expectedSessionID ??= warmup.sessionID
    if (warmup.sessionID !== expectedSessionID) {
      throw new Error("warm-up returned a different sessionID; same-session measurement is not possible")
    }
    if (!(await readContainerRunning(options, fetcher))) {
      throw new Error("container was not running after context warm-up; warm runtime start could not be confirmed")
    }
    const warm = await readContext(options, fetcher)
    if (warm.sessionID !== expectedSessionID) {
      throw new Error("timed warm context returned a different sessionID")
    }
    const idleStartedAt = performance.now()
    await waitForContainerClose(options, fetcher)
    const observedIdleMs = performance.now() - idleStartedAt
    const cold = await readContext(options, fetcher)
    if (cold.sessionID !== expectedSessionID) {
      throw new Error("cold reopen returned a different sessionID; same-session restore was not proven")
    }
    if (!(await readContainerRunning(options, fetcher))) {
      throw new Error("container was not running after cold context; runtime reopen could not be confirmed")
    }
    samples.push({ observedIdleMs, warmMs: warm.elapsedMs, coldMs: cold.elapsedMs, coldDeltaMs: cold.elapsedMs - warm.elapsedMs })
  }

  return {
    samples,
    warm: idleSummary(samples.map((sample) => sample.warmMs)),
    cold: idleSummary(samples.map((sample) => sample.coldMs)),
    delta: idleSummary(samples.map((sample) => sample.coldDeltaMs)),
  }
}

function positiveIntegerEnv(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined) return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`)
  return value
}

async function main(): Promise<void> {
  if (!base || !token) {
    console.error("Set HARNESS_URL and API_TOKEN (and optionally a conversation key).")
    process.exitCode = 1
    return
  }

  if (process.env.BENCH_IDLE === "1") {
    if (!process.argv[2]) {
      console.error("BENCH_IDLE=1 requires an explicit isolated conversation key with an existing session.")
      process.exitCode = 1
      return
    }
    try {
      const result = await measureIdleCloseReopen({
        base,
        key,
        headers,
        samples: positiveIntegerEnv("BENCH_IDLE_SAMPLES", 3),
        closeTimeoutMs: positiveIntegerEnv("BENCH_IDLE_CLOSE_TIMEOUT_MS", 120_000),
        requestTimeoutMs: positiveIntegerEnv("BENCH_IDLE_REQUEST_TIMEOUT_MS", 30_000),
        pollIntervalMs: positiveIntegerEnv("BENCH_IDLE_POLL_MS", 1_000),
      })
      const print = (label: string, summary: IdleSummary) => {
        const p95 = summary.p95 === undefined ? "" : `  p95 ${ms(summary.p95)}`
        const p99 = summary.p99 === undefined ? "" : `  p99 ${ms(summary.p99)}`
        console.log(`${label.padEnd(15)} p50 ${ms(summary.p50)}${p95}${p99}  min ${ms(summary.min)}  max ${ms(summary.max)}`)
      }
      console.log(`idle close/reopen: ${base}  conversation: ${key}`)
      console.log(`raw samples     ${JSON.stringify(result.samples)}`)
      print("warm context", result.warm)
      print("cold reopen", result.cold)
      print("cold - warm", result.delta)
    } catch (error) {
      console.error(error instanceof Error ? error.message : "idle benchmark failed")
      process.exitCode = 1
    }
    return
  }

  const count = skipTurn ? 0 : turnCount(process.env.BENCH_TURNS, process.argv[2])
  const client: Client = {
    url: `${base}/api/conversations/${encodeURIComponent(key)}`,
    headers,
    fetcher: fetch,
    now: () => performance.now(),
  }
  function print(label: string, values: number[]) {
    const s = stats(values)
    console.log(`${label.padEnd(22)} n=${s.n}  p50 ${ms(s.p50)}  p95 ${ms(s.p95)}  p99 ${ms(s.p99)}  min ${ms(s.min)}  max ${ms(s.max)}`)
  }
  console.log(`harness: ${base}  conversation: ${key}`)
  print("/health", await healthSamples())
  print("SSE connect", await sseConnectSamples(client))

  if (skipTurn) {
    console.log("turn           skipped (BENCH_TURN=0)")
  } else {
    const samples = []
    for (let i = 0; i < count; i++) {
      const sample = await measureTurn(client)
      console.log(`turn ${i + 1}/${count} ${JSON.stringify(sample)}`)
      samples.push(sample)
    }
    print("turn SSE connect", samples.map(s => s.connectMs))
    print("POST receipt", samples.map(s => s.postMs))
    print("first assistant text", samples.map(s => s.firstTextMs))
    print("last text to settled", samples.map(s => s.lastTextToSettledMs))
    print("settled", samples.map(s => s.settledMs))
  }

  // SSE connections can keep the event loop alive after cancel.
  process.exit(0)
}

if (import.meta.main) {
  try {
    await main()
  } catch (error) {
    console.error(error instanceof Error ? error.message : "benchmark failed")
    process.exit(1)
  }
}
