import type { CredentialEntry } from "@opencode/client"
import { callJson, wasm } from "./runtime.js"

export interface ProviderSnapshot {
  revision: number
  credentials: CredentialEntry[]
  // Keep tombstones so a restored checkpoint cannot reactivate a disconnected account.
  managed: string[]
}

type KeyFacts =
  | { stage: "manage"; method: string; valid: boolean; matched: boolean }
  | { stage: "owner"; matched: boolean }
  | { stage: "snapshot"; matched: boolean; available: boolean }
  | { stage: "candidate"; count: number }
  | { stage: "credential"; count: number; valid: boolean }
  | { stage: "keyShape"; keyType: boolean; printable: boolean; keyLength: number }
  | { stage: "create"; extras: boolean; revisionString: boolean; mode: string; cleanName: boolean; integerDays: boolean; integerLimit: boolean }
  | { stage: "remove"; extras: boolean; revisionString: boolean; id: string }
  | { stage: "bearer"; valid: boolean }
  | { stage: "grant"; valid: boolean; status: number }
  | { stage: "mutate"; method: string; valid: boolean; matched: boolean; count: number;
      revisionLength?: number; nameLength?: number; setting?: string; mode?: string; available?: boolean; days?: number; limit?: number }
  | { stage: "active"; matched: boolean; now: number; expiresAt: number }
  | { stage: "issue"; now: number; days: number }
  | { stage: "list"; now: number; window: number; count: number }
  | { stage: "access"; setting: string; mode: string; brokered: boolean; available: boolean }
  | { stage: "meter"; now: number; window: number; matched: boolean; count: number; limit: number }

export interface ProviderKeyPlan {
  action: "parse" | "inspect" | "list" | "manage" | "allow" | "reject" | "use" | "skip" | "check" | "grant" | "forward"
    | "revoke" | "issue" | "isolate" | "keep" | "prune" | "store" | "meter" | "reset" | "append"
  status: number
  code: string
  message: string
  window: number
  expiresAt: number
  usedToday: number
}

function providerKeyPlan(facts: KeyFacts): ProviderKeyPlan {
  return callJson(facts, wasm.provider_keys_plan)
}

// Strict objects read and transform each declared property before checking
// presence, then enumerate extras (including inherited keys) without reading them.
function fields(source: unknown) {
  const input = source
  if (!input || typeof input !== "object" || Array.isArray(input)) return
  const declared = new Set<string>()
  return {
    read(key: string, trim = false): unknown {
      declared.add(key)
      const raw: unknown = Reflect.get(input, key)
      const value = trim && typeof raw === "string" ? raw.trim() : raw
      return key in input ? value : undefined
    },
    extras() {
      for (const key in input) if (!declared.has(key)) return true
      return false
    },
  }
}

type Draft = { expectedRevision: string; mode: "model" | "agent"; name: string; expiresDays: number; dailyRequests: number }

export function validProviderKeyShape(key: string | undefined) {
  return providerKeyPlan({ stage: "keyShape", keyType: key !== undefined,
    printable: key !== undefined && !/[^!-~]/.test(key), keyLength: key?.length ?? 0 }).action === "use"
}

function usableKey(value: CredentialEntry["value"] | undefined) {
  // Preserve RegExp.test's string coercion. Never serialize the value or key.
  const key = value?.type === "key" ? `${value.key}` : undefined
  return validProviderKeyShape(key) && value?.type === "key" ? value.key : undefined
}

function activeOpenAI(entry: CredentialEntry) {
  return entry.integrationID === "openai" && entry.active
}

export const providerKeysBackend = {
  providerKeyPlan,
  providerKeyCreate(input: unknown): Draft | undefined {
    const body = fields(input)
    if (!body) return
    const expectedRevision = body.read("expectedRevision")
    const mode = body.read("mode")
    const name = body.read("name", true)
    const cleanName = typeof name === "string" && /^[^\p{Cc}\p{Cf}]+$/u.test(name)
    const expiresDays = body.read("expiresDays")
    const dailyRequests = body.read("dailyRequests")
    const plan = providerKeyPlan({ stage: "create", extras: body.extras(), revisionString: typeof expectedRevision === "string",
      mode: mode === "agent" || mode === "model" ? mode : "", cleanName,
      integerDays: Number.isSafeInteger(expiresDays), integerLimit: Number.isSafeInteger(dailyRequests) })
    if (plan.action === "parse") return { expectedRevision, mode, name, expiresDays, dailyRequests } as Draft
    return undefined
  },
  providerKeyRemove(input: unknown): { expectedRevision: string; id: string } | undefined {
    const body = fields(input)
    if (!body) return
    const expectedRevision = body.read("expectedRevision")
    const id = body.read("id")
    const plan = providerKeyPlan({ stage: "remove", extras: body.extras(), revisionString: typeof expectedRevision === "string",
      id: typeof id === "string" && /^[a-fA-F0-9-]{36}$/.test(id) ? id : "" })
    if (plan.action === "parse") return { expectedRevision, id } as { expectedRevision: string; id: string }
    return undefined
  },
  providerOpenAIKey(snapshot: ProviderSnapshot, revision?: number) {
    const eligibility = providerKeyPlan({ stage: "snapshot", matched: revision === undefined || snapshot.revision === revision,
      available: snapshot.managed.includes("openai") })
    if (eligibility.action !== "inspect") return
    const active = snapshot.credentials.filter(activeOpenAI)
    if (providerKeyPlan({ stage: "candidate", count: active.length }).action !== "inspect") return
    const value = active[0]?.value
    return usableKey(value)
  },
  providerKeyModes(setting: string): { model: boolean; agent: boolean; brokered: boolean } {
    return callJson(setting, wasm.provider_keys_modes)
  },
}
