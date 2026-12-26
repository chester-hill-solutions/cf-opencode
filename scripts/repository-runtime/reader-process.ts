import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Recovery } from "./continuity"

// Host-side launcher for the fresh-process reader. The child gets only local
// controller configuration plus the verified identity/binding and recovery
// payload; no caller-supplied store path is sent on the protocol.
export type ObjectiveReaderProcessOptions = {
  root: string
  endpoint: string
  token: string
}

type ReaderRequest =
  | { op: "open"; identity: unknown; binding: unknown }
  | { op: "recover"; recovery: Recovery }
  | { op: "close" }

export async function startObjectiveReaderProcess(options: ObjectiveReaderProcessOptions) {
  const script = join(import.meta.dir, "reader.ts")
  const child = Bun.spawn([process.execPath, "run", script], {
    stdin: "pipe", stdout: "pipe", stderr: "inherit",
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR ?? tmpdir(),
      OBJECTIVE_CONTROLLER_ROOT: options.root,
      OBJECTIVE_CONTROLLER_ENDPOINT: options.endpoint,
      OBJECTIVE_CONTROLLER_TOKEN: options.token,
    },
  })
  const stream = child.stdout.getReader()
  const decoder = new TextDecoder()
  let buffered = ""
  let nextID = 0
  async function readLine() {
    for (;;) {
      const index = buffered.indexOf("\n")
      if (index >= 0) {
        const line = buffered.slice(0, index)
        buffered = buffered.slice(index + 1)
        return line
      }
      const chunk = await stream.read()
      if (chunk.done) throw new Error("Objective reader exited")
      buffered += decoder.decode(chunk.value, { stream: true })
    }
  }
  async function send<T>(request: ReaderRequest): Promise<T> {
    const id = ++nextID
    child.stdin.write(JSON.stringify({ ...request, id }) + "\n")
    await child.stdin.flush()
    const reply = JSON.parse(await readLine()) as { id: number; ok: boolean; value?: unknown; error?: string }
    if (reply.id !== id) throw new Error("Objective reader reply mismatch")
    if (!reply.ok) throw new Error(reply.error ?? "Objective reader refused")
    return reply.value as T
  }
  return {
    async open(identity: unknown, binding: unknown) {
      const opened = await send<{ pid?: number } | undefined>({ op: "open", identity, binding })
      if (!opened?.pid || opened.pid === process.pid) throw new Error("Objective reader is not a fresh process")
      return opened.pid
    },
    recover: (recovery: Recovery) => send<Record<string, unknown>>({ op: "recover", recovery }),
    async close() {
      try { await send<{ closed?: boolean }>({ op: "close" }) } catch { /* already closed */ }
      try { await stream.cancel() } catch { /* closed */ }
      try { child.kill() } catch { /* exited */ }
      try { await child.exited } catch { /* exited */ }
    },
  }
}

export type ObjectiveReaderProcess = Awaited<ReturnType<typeof startObjectiveReaderProcess>>
