import { bool, callOut, wasm, writeText } from "./runtime.js"
import { GrantStep, type Mutation } from "./wasm-agent-access-grant.js"
import type { AgentRef } from "../tenancy"

export { GrantStep }
export type Recipient = AgentRef & { userID: string }
export type Candidate = Recipient & { slackTeamID: string }
export type Grant = Candidate & { channelHash: string; channelCount: number }
type Pin = keyof Candidate | "channelHash" | "email" | "userCreated" | "tenantCreated" | "agentCreated" | "sharedCreated" | "targetCreated"

interface Layout {
  pin: Pin[]
  grant: (keyof Grant)[]
  recipient: (keyof Recipient)[]
  access: ("name" | "revision")[]
  receipt: ("revision" | "updatedAt" | "grant")[]
  event: ("action" | "revision" | "previousRevision")[]
}

let cached: Layout | undefined
export function grantLayout(): Layout {
  return cached ??= JSON.parse(callOut(wasm.access_layout))
}

export function project<T extends object, K extends keyof T>(value: T, fields: K[]): Pick<T, K> {
  const result = {} as Pick<T, K>
  for (const field of fields) result[field] = value[field]
  return result
}

export const accessGrant = {
  admin(method: string, available: boolean) {
    const { pointer, length } = writeText(method)
    return wasm.access_admin(pointer, length, +available)
  },
  forward(input: unknown) {
    return wasm.access_forward(+(input !== null && typeof input === "object"), +Array.isArray(input))
  },
  store(method: string) {
    const { pointer, length } = writeText(method)
    return wasm.access_store(pointer, length)
  },
  freshness(active: boolean, checked = false, found = false, pinned = false) {
    return wasm.access_freshness(+active, +checked, +found, +pinned)
  },
  browser(grant: Grant | null, body: Record<string, unknown>) {
    return bool(wasm.access_browser(+!!grant, +(!!grant && grant.userID === body.userID),
      +(!!grant && grant.tenantID === body.tenantID), +(!!grant && grant.agentID === body.agentID)))
  },
  mutation(method: Mutation, fresh: boolean, active: boolean, keys: number) {
    return wasm.access_mutation(method, +fresh, +active, keys)
  },
  candidate(body: Record<string, unknown>): Candidate | null {
    const { tenantID, agentID, userID, slackTeamID } = body
    const candidate = { tenantID, agentID, userID, slackTeamID }
    // Never serialize an untrusted nested object, email or channel digest.
    const { pointer, length } = writeText(JSON.stringify(candidate, (key, value: unknown) =>
      key === "" || typeof value === "string" ? value : null))
    const email = typeof body.email === "string" && !!body.email
    return bool(wasm.access_candidate(pointer, length, +email, +(typeof body.channelHash === "string"))) ? candidate as Candidate : null
  },
  mapped(count: number) {
    return bool(wasm.access_mapped(count))
  },
  verified(found: boolean, email: boolean, mappings: boolean) {
    return wasm.access_verified(+found, +email, +mappings)
  },
  failure(code: GrantStep): { status: number; error: string | null } {
    return JSON.parse(callOut((out, length) => wasm.access_failure(code, out, length)))
  },
}
