import { z } from "zod"
import { isConversationEventName, isConversationResult, type ConversationTelemetryEnvelope } from "./conversation/telemetry"
import { sha256Hex } from "./control-auth"

const label = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/)
const scope = z.strictObject({
  tenantID: label, workspaceID: label, runID: z.uuidv4(), purpose: z.enum(["diagnostics", "support"]),
})
const pem = z.string().max(4096).regex(/^-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=\n]+\n-----END PUBLIC KEY-----$/)
const count = z.int().nonnegative()
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const payload = z.enum(["none", "redacted-text"])
const maxAge = 7 * 86_400_000
export const maxEvents = 128

export const tracePolicy = z.strictObject({
  scope, revision: z.uuidv4(), expiresAt: count, signerSPKI: pem, recipientSPKI: pem, payload: payload.default("none"),
})
export type TraceScope = z.infer<typeof scope>
export type TracePolicy = z.infer<typeof tracePolicy>
export type TraceAuthority = {
  scope: TraceScope
  /** An authenticated host lookup, independent of both the recording and bundle. */
  policy(): Promise<unknown>
}

export const manifest = z.strictObject({
  version: z.literal(1), bundleID: z.uuidv4(), capturedAt: count, expiresAt: count,
  scopeSHA256: digest, revision: z.uuidv4(), recipientSHA256: digest, signerSHA256: digest,
  eventCount: count.max(maxEvents), dropped: count, payload,
})
export const proof = manifest.extend({ ciphertextSHA256: digest })
export type TraceProof = z.infer<typeof proof>

// Strip all optional correlation IDs, labels and unknown fields. Keep only the
// shared lifecycle vocabulary, timestamps and bounded operational measurements.
const event = z.object({
  event: z.custom<ConversationTelemetryEnvelope["event"]>(isConversationEventName),
  at: z.iso.datetime({ precision: 3 }), schemaVersion: z.literal(1),
  result: z.custom<NonNullable<ConversationTelemetryEnvelope["result"]>>(isConversationResult).optional(),
  attempt: count.optional(), durationMs: z.number().nonnegative().optional(),
  count: count.optional(), bytes: count.optional(),
})
export const timeline = z.array(event).max(maxEvents)
export const traceRecording = z.strictObject({ scope, events: timeline, dropped: count })
// A backstop for recognizable credential forms. The approved source must
// already have redacted private material before returning this optional text.
const credential = /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:authorization|set-cookie|cookie)\s*:|\bbearer\s+\S+|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[a-z0-9_.-]{8,})/i
export const traceContent = z.strictObject({
  scope, events: timeline, text: z.string().min(1).max(16_384).refine(text => !credential.test(text)).optional(),
})

export function demand(condition: unknown): asserts condition {
  if (!condition) throw new Error("Trace unavailable")
}

export function scopeDigest(value: TraceScope) {
  return sha256Hex(JSON.stringify(scope.parse(value)))
}

export async function current(authority: TraceAuthority) {
  const [expected, raw] = await Promise.all([scopeDigest(authority.scope), authority.policy()])
  const policy = tracePolicy.parse(raw)
  demand(await scopeDigest(policy.scope) === expected)
  const remaining = policy.expiresAt - Date.now()
  demand(remaining > 0 && remaining <= maxAge)
  return policy
}

export async function binding(policy: TracePolicy) {
  const { scope, revision, recipientSPKI, signerSPKI, expiresAt, payload } = policy
  const [scopeSHA256, recipientSHA256, signerSHA256] = await Promise.all([
    scopeDigest(scope), sha256Hex(recipientSPKI), sha256Hex(signerSPKI),
  ])
  return { scopeSHA256, recipientSHA256, signerSHA256, revision, expiresAt, payload }
}

export async function confirm(policy: TracePolicy, receipt: TraceProof) {
  const expected = await binding(policy)
  for (const key of Object.keys(expected) as Array<keyof typeof expected>) demand(receipt[key] === expected[key])
  demand(receipt.capturedAt <= Date.now() && receipt.expiresAt - receipt.capturedAt <= maxAge && receipt.expiresAt > Date.now())
}
