/**
 * Canary thread ownership: which app owns a brand-new thread in the canary
 * channel. Claim is first-writer-wins and idempotent for the same thread; a
 * different thread is a separate key, so this never grows into a table scan.
 */

import { workBackend as backend } from "./blood/api-work"

interface OwnershipStorage {
  get<T>(key: string): Promise<T | undefined>
  put(key: string, value: unknown): Promise<void>
}

type ThreadRequest = { action: "claim" | "lookup"; channel: string; threadTs: string }

export async function canaryThreadRoute(storage: OwnershipStorage, request: Request): Promise<Response> {
  const body = parseThreadRequest(await request.json().catch(() => undefined))
  if (!body) return Response.json({ error: "invalid thread ownership" }, { status: 400 })
  const key = `slackCanaryThread:${body.channel}:${body.threadTs}`
  const stored = await storage.get<unknown>(key)
  if (stored !== undefined) {
    return validRow(stored, body) ? Response.json({ owned: true }) : Response.json({ error: "thread ownership unavailable" }, { status: 503 })
  }
  if (body.action === "claim") await storage.put(key, { channel: body.channel, threadTs: body.threadTs, claimedAt: Date.now() })
  return Response.json({ owned: body.action === "claim" })
}

function parseThreadRequest(body: unknown): ThreadRequest | undefined {
  const result = backend.parseThreadRequest(body)
  if (!result.valid) return undefined
  const action = result.action === "claim" || result.action === "lookup" ? result.action : undefined
  return action === undefined ? undefined : { action, channel: result.channel, threadTs: result.threadTs }
}

function validRow(row: unknown, body: ThreadRequest): boolean {
  return backend.validThreadRow(row, body.channel, body.threadTs)
}
