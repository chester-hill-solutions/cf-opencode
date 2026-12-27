import { memoryPortBackend as backend } from "../blood/api-memory-port"
import type { MemoryEntry, MemoryScope, MemorySelection } from "../memory"
import { SOUL } from "../soul"
import type { SlackEventRequest } from "./requests"

/**
 * The harness side of memory: one stored copy in the Settings DO, read by every
 * conversation and written by the commands. It answers cold — no runtime, no
 * model — because knowing what the team said must never depend on a container.
 *
 * URL/query encoding, context projection, ordered remember request
 * bodies, write-outcome precedence and soul/team/user prompt assembly run in
 * blood/backend/memory_port.blood. Network fetches, response JSON parsing/catch
 * and unavailable-error throwing stay here.
 */

const MEMORY_PORT = backend.memoryPortConstants()

export interface MemoryContext {
  team: MemoryEntry[]
  user: MemoryEntry[]
}

export type MemoryWrite =
  | { ok: true; entry: MemoryEntry }
  | { ok: false; error: string }

export interface MemoryServices {
  context(user?: string): Promise<MemoryContext>
  remember(scope: MemoryScope, text: string, user?: string): Promise<MemoryWrite>
  forget(selection: MemorySelection, user?: string): Promise<MemoryWrite>
}

/** An author in a channel is not a private audience. Check the reply destination too. */
export function personalMemoryUser(event: SlackEventRequest["event"], destination: string): string | undefined {
  return event.channel_type === "im" && event.type === "message" && event.channel === destination &&
    destination.startsWith("D") && event.user ? event.user : undefined
}

export async function scopedMemoryContext(memory: MemoryServices, user: string | undefined): Promise<MemoryContext> {
  const context = await memory.context(user)
  return user ? context : { team: context.team, user: [] }
}

interface Stub {
  fetch(input: string | Request, init?: RequestInit): Promise<Response>
}

export function memoryServices(settings: () => Stub): MemoryServices {
  return {
    async context(user) {
      const response = await settings().fetch(backend.memoryPortContextUrl({ user }))
      if (!response.ok) throw new Error(MEMORY_PORT.unavailableError)
      const body = await response.json() as { team?: MemoryEntry[]; user?: MemoryEntry[] }
      // Preserve the original body.team read (a null JSON body throws TypeError).
      void body.team
      return backend.memoryPortContextResult<MemoryEntry[], MemoryEntry[]>({ payload: body })
    },
    remember(scope, text, user) {
      return write(settings, backend.memoryPortRememberBody({ scope, text, user }))
    },
    forget({ scope, index, expectedId }, user) {
      return write(settings, backend.memoryPortForgetBody({ scope, index, expectedId, user }))
    },
  }
}

async function write(settings: () => Stub, body: string): Promise<MemoryWrite> {
  const stub = settings()
  const response = await stub.fetch(MEMORY_PORT.url, {
    method: MEMORY_PORT.method,
    headers: { "content-type": MEMORY_PORT.contentType },
    body,
  })
  const payload = await response.json().catch(() => undefined) as { entry?: MemoryEntry; error?: string } | undefined
  return backend.memoryPortWriteOutcome<MemoryEntry, string>({ ok: response.ok, payload })
}

/**
 * The prompt block: soul first, then team memory, then this person's. Soul is
 * the only part allowed to instruct; everything below it is quoted data.
 */
export function renderMemoryContext(memory: MemoryContext | undefined): string {
  return backend.memoryPortRenderContext({ memory, soul: SOUL })
}
