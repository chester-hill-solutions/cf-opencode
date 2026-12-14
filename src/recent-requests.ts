import { z } from "zod"
import type { TurnState } from "./turn-policy"

export const recentRequestLimit = 60
const states = ["queued", "accepted", "dispatched", "running", "completed", "failed", "cancelled", "unknown"] as const satisfies readonly TurnState[]

export const recentRequests = z.strictObject({
  requests: z.array(z.strictObject({
    reference: z.string().regex(/^[0-9a-f]{16}$/),
    acceptedAt: z.iso.datetime(),
    state: z.enum(states),
  })).max(recentRequestLimit),
  limited: z.boolean(),
})
export type RecentRequests = z.infer<typeof recentRequests>

async function digest(value: unknown) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value)))
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("")
}

/** A visual matching aid only. Never accept it as a lookup key or authorization. */
export async function fingerprintReference(conversation: string, fingerprint: string) {
  return (await digest(["browser-request-reference-v1", conversation, fingerprint])).slice(0, 16)
}

export async function requestReference(conversation: string, key: string) {
  return fingerprintReference(conversation, await digest(key))
}
