import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export function request(id: number) {
  return { key: "op-" + id, intent: "reserve-" + id, receipt: "receipt-" + id, wake: "wake-" + id, state: "held" }
}

type Action = "init" | "read" | "commit" | "conflict" | "before-commit" | "before-pointer" | "before-reply" | "after-ack" |
  "sync-error" | "enospc" | "dir-sync-error" | "reply-error" | "cleanup-error"
type Row = ReturnType<typeof request>
type Sample = { ms: number; generation: number }
type Event =
  | { kind: "ack"; data: Sample & { row: Row; replayed: boolean; bytes: number } }
  | { kind: "observed"; data: Sample & { rows: Row[] } }
  | { kind: "initialized"; data: Sample }
  | { kind: "ready"; data: unknown }
  | { kind: "busy" | "unknown" | "conflict" | "rejected" | "restore" | "cleanup"; data: { message: string; key: string } }

async function* messages(stdout: ReadableStream<Uint8Array>) {
  let pending = ""
  const decoder = new TextDecoder()
  for await (const chunk of stdout) {
    const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n")
    pending = lines.pop() ?? ""
    for (const line of lines) yield JSON.parse(line) as Event
  }
  assert.equal(pending, "", "Incomplete snapshot receipt")
}

// Kill only at an explicit barrier. A timeout or an unexpected early exit is a failed test.
type Options = { count?: number; paused?: () => Promise<void> }
export async function run(root: string, action: Action, id = 1, { count = 1, paused }: Options = {}) {
  const child = Bun.spawn([
    process.execPath, "--no-env-file", "--no-install", join(import.meta.dir, "child.ts"),
    action, String(id), String(count),
  ], {
    cwd: root, env: { PROBE_MARKER: readFileSync(join(root, "marker"), "utf8") },
    stdin: "ignore", stdout: "pipe", stderr: "ignore",
  })
  const events: Event[] = []
  const timeout = setTimeout(() => child.kill("SIGKILL"), 90_000)
  try {
    for await (const event of messages(child.stdout)) {
      events.push(event)
      if (event.kind === "ready") {
        await paused?.()
        child.kill("SIGKILL")
      }
    }
    const code = await child.exited
    return { code, signal: child.signalCode, events }
  } finally {
    clearTimeout(timeout)
    if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL")
    await child.exited
  }
}

export async function fixture<T>(check: (root: string) => Promise<T>, fillerMiB = 0) {
  const root = mkdtempSync("/tmp/port-snapshot-")
  try {
    writeFileSync(join(root, "marker"), crypto.randomUUID(), { mode: 0o600 })
    const initial = await run(root, "init", fillerMiB)
    assert.equal(initial.code, 0, "Snapshot initialization failed")
    assert.deepEqual(initial.events.map(e => e.kind), ["initialized"])
    return await check(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

export async function recover(root: string, generation: number) {
  const result = await run(root, "read")
  assert.equal(result.code, 0, "Snapshot recovery failed")
  assert.equal(result.events.length, 1)
  const event = result.events[0]
  assert(event?.kind === "observed")
  assert.equal(event.data.generation, generation)
  assert.deepEqual(event.data.rows, Array.from({ length: generation }, (_, i) => request(i + 1)))
  return event.data.ms
}
