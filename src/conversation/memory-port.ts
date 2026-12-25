import { backend } from "../blood/backend"
import type { MemoryEntry, MemoryScope } from "../memory"
import { SOUL } from "../soul"

/**
 * The harness side of memory: one stored copy in the Settings DO, read by every
 * conversation and written by the commands. It answers cold — no runtime, no
 * model — because knowing what the team said must never depend on a container.
 *
 * URL/query encoding, context projection, ordered remember/forget request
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
  forget(scope: MemoryScope, index: number, user?: string): Promise<MemoryWrite>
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
      return write(settings, "remember", { scope, text, user })
    },
    forget(scope, index, user) {
      return write(settings, "forget", { scope, index, user })
    },
  }
}

async function write(
  settings: () => Stub,
  kind: "remember" | "forget",
  input: { scope: unknown; text?: unknown; index?: unknown; user?: unknown },
): Promise<MemoryWrite> {
  const stub = settings()
  const body = kind === "remember"
    ? backend.memoryPortRememberBody({ scope: input.scope, text: input.text, user: input.user })
    : backend.memoryPortForgetBody({ scope: input.scope, index: input.index, user: input.user })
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
