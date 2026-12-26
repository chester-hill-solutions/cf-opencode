import type { HarnessSettings, OnboardingState } from "../settings.js"
import type { Cancellation, Cutover } from "./api-settings-cutover.js"
import { callOut, wasm } from "./runtime.js"

type Recovery = "cutover" | "cancel"
type Secret = "putSecret" | "deleteSecret"
interface Validation {
  status: number
  conflict: number
  ok: true
  oauthPrefix: string
  cursor: string
  prefix: string
  limit: number
  owner: string
  settings: string
  digest: string
  snapshot: ["conversationID", "sessionID", "reservationID"]
  cutover: (keyof Cutover)[]
  cancel: (keyof Cancellation)[]
  put: ["version", "updatedAt"]
  onboarding: ["onboarding", "updatedAt"]
  increment: number
  errors: Record<"state" | Recovery | Secret | `${Recovery}Object` | "cursor" | "owner" | "busy" | "json" | "snapshot" | "proof", string>
}

export const validation: Validation = JSON.parse(callOut(wasm.settings_validation))
const cursorPattern = new RegExp(validation.cursor)
const digestPattern = new RegExp(validation.digest)

export function invalid(error: string, status = validation.status) {
  return Response.json({ error }, { status })
}

export function conversationPage(cursor: string) {
  const { prefix, limit } = validation
  if (cursor && !cursorPattern.test(cursor)) return invalid(validation.errors.cursor)
  return { prefix, limit, ...(cursor ? { startAfter: prefix + cursor } : {}) }
}

export function conversationResult(rows: Map<string, { key: string }>) {
  const conversations = [...rows.values()]
  return { conversations, nextCursor: rows.size === validation.limit ? (conversations.at(-1) as { key: string }).key : null }
}

const ownerEffects = ["ack", "put", "existing", "conflict", "delete"] as const
export function ownerEffect(acquire: boolean, occupied: boolean, matches: boolean) {
  return ownerEffects[wasm.settings_owner(Number(acquire), Number(occupied), Number(matches))]
}

function bounded(value: unknown): value is string {
  return typeof value === "string" && Boolean(wasm.settings_id(value.length, Number(Boolean(value.trim().length))))
}

export function snapshotScope(params: URLSearchParams): [string, string, string] | Response {
  const scope = validation.snapshot.map(field => params.get(field))
  if (!scope.every(bounded)) return invalid(validation.errors.snapshot)
  // Mapping the three policy fields preserves tuple length.
  return scope as [string, string, string]
}

function validField(field: keyof Cutover | keyof Cancellation, value: unknown) {
  if (field === "expectedSnapshotID") return typeof value === "string" && digestPattern.test(value)
  if (field === "throughSeq") return typeof value === "number" && wasm.settings_sequence(
    Number(Number.isSafeInteger(value)), Number(value < 0))
  return bounded(value)
}

function record(body: unknown): body is Record<string, unknown> {
  return Boolean(body) && typeof body === "object" && !Array.isArray(body)
}

// Capture all fields once in request order; guard order differs for cutover.
export function cutoverInput(body: unknown): Cutover | Response {
  if (!record(body)) return invalid(validation.errors.cutoverObject)
  const { conversationID, cutoverID, expectedSnapshotID, sessionID, throughSeq } = body
  const value = { conversationID, cutoverID, expectedSnapshotID, sessionID, throughSeq }
  return validation.cutover.every(key => validField(key, value[key])) ? value as Cutover : invalid(validation.errors.cutover)
}

export function cancelInput(body: unknown): Cancellation | Response {
  if (!record(body)) return invalid(validation.errors.cancelObject)
  const { conversationID, reservationID, expectedSnapshotID } = body
  const value = { conversationID, reservationID, expectedSnapshotID }
  return validation.cancel.every(key => validField(key, value[key])) ? value as Cancellation : invalid(validation.errors.cancel)
}

export function needsProof<T>(parsed: { ok: false; error: string } | { ok: true; value: T }): parsed is { ok: true; value: T } {
  return wasm.settings_reconcile(Number(parsed.ok), 0) === 1
}

export function verifiedProof(matches: boolean) {
  return wasm.settings_reconcile(1, Number(matches)) === 2
}

export function validSecret(action: Secret, body: { key?: string; value?: string }) {
  const put = action === "putSecret"
  const key = Boolean(body.key)
  return wasm.settings_secret(Number(put), Number(key), Number(put && key && typeof body.value === "string"))
}

export function settingsWrite(settings: HarnessSettings, current: HarnessSettings) {
  if (Object.values(settings.permissions).some(list => wasm.settings_combined_rules(list.length))) {
    return invalid(callOut(wasm.settings_rules_error))
  }
  const [version, timestamp] = validation.put
  return { ...settings, [version]: current.version + validation.increment, [timestamp]: Date.now() }
}

export function onboardingWrite(current: HarnessSettings, patch: Partial<OnboardingState>) {
  const [field, timestamp] = validation.onboarding
  const onboarding = { ...current[field], ...patch }
  return { ...current, [field]: onboarding, [timestamp]: Date.now() }
}

const oauthEffects = ["refuse", "issue", "consume"] as const
export function oauthEffect(action: "oauth" | "consume", present: boolean) {
  return oauthEffects[wasm.settings_oauth_effect(Number(action === "consume"), Number(present))]
}
