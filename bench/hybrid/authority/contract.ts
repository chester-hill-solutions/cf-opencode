import { createHash } from "node:crypto"
import { z } from "zod"
import { decideObjectiveAuthority, type ObjectiveAuthorityInput } from "../../../src/objective-authority"

// Proposed projection of one operation. Only opaque references and public
// fixture digests are used here. No prompts, credentials or private hashes.
const id = z.string().regex(/^[a-z0-9-]{1,64}$/)
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const pin = z.strictObject({
  schemaVersion: z.literal(1), tenant: id, objective: id, revision: z.int().positive(),
  turn: id, operation: id, attempt: id, generation: id, payload: digest,
})
const direction = z.strictObject({ event: id, principal: id })
const grant = z.strictObject({
  parent: id, child: id, depth: z.literal(1), authority: id, policy: id, outcome: z.literal("allow"), decision: digest,
  resource: digest, audience: id, scope: z.literal("dispatch"), expiresAt: z.int().positive(),
})
const review = direction.extend({
  verdict: z.enum(["accept", "refuse"]), rationaleRef: id, result: digest, check: digest,
})
const result = z.strictObject({
  callback: pin, effect: z.enum(["requested", "unknown", "observed"]), usage: z.enum(["held", "unknown", "settled"]),
  output: digest.nullable(), check: digest.nullable(), review: review.nullable(),
})
export const envelope = z.strictObject({
  pin, instruction: direction, grant, approval: direction, actor: id, result,
})
export type Envelope = z.infer<typeof envelope>

// A frozen synthetic episode. The later direction and unrelated attempt
// have their own identities and cannot overwrite the historical review.
const episode = z.tuple([
  envelope, direction.extend({ parent: id, kind: z.literal("steer") }), pin,
])
export type Episode = z.infer<typeof episode>
export type Trusted = {
  facts: ObjectiveAuthorityInput; pin: Envelope["pin"]; director: string; authorizer: string
  events: { instruction: string; approval: string; steer: string; review: string; rationaleRef: string; verdict: "accept" | "refuse" }
  approver: string; reviewer: string; output: string; check: string; steer: string
}

function equal(left: unknown, right: unknown) {
  return JSON.stringify(left) === JSON.stringify(right)
}

// The schema fixes record keys and order before encoding. This deliberately
// small fixture is not a general canonical JSON or signature implementation.
export function checkpoint(rows: Episode) {
  const parsed = episode.safeParse(rows)
  if (!parsed.success) throw new Error("Invalid episode")
  const bytes = JSON.stringify(["causal-v1", parsed.data.length, parsed.data])
  return createHash("sha256").update(bytes).digest("hex")
}

function sameActors(item: Envelope, trusted: Trusted) {
  return item.instruction.principal === trusted.director && trusted.director === trusted.facts.subjectID && item.grant.authority === trusted.authorizer &&
    item.approval.principal === trusted.approver && item.actor === trusted.facts.actor.agentID &&
    item.instruction.event === trusted.events.instruction && item.approval.event === trusted.events.approval &&
    item.instruction.event !== item.approval.event
}

function sameGrant(item: Envelope, trusted: Trusted) {
  const { parent, grant, intent } = trusted.facts
  const binding = item.grant
  return binding.parent === parent.id && binding.child === grant.id && binding.audience === intent.audience &&
    binding.resource === parent.expectedBaseCommit && binding.expiresAt === grant.expiresAt &&
    binding.policy === grant.policyRevision && binding.scope === intent.operation
}

async function authority(item: Envelope, trusted: Trusted) {
  const { facts } = trusted
  if (!sameActors(item, trusted) || !sameGrant(item, trusted)) throw new Error("Authority mismatch")
  if (!equal(item.pin, pin.parse(trusted.pin)) || item.pin.tenant !== facts.actor.tenantID ||
    item.pin.objective !== facts.intent.objectiveID || item.pin.payload !== facts.intent.digest) throw new Error("Operation mismatch")
  const evaluation = await decideObjectiveAuthority(facts)
  if (evaluation.decision !== "allow" || evaluation.fingerprint !== item.grant.decision) throw new Error("Authority denied")
}

// Proposed preflight oracle only. The caller provides current trusted facts
// and the original receipt from the same scope. This function cannot dispatch.
type Lookup = { status: "new" } | { status: "unknown" } | { status: "retained"; prior: Envelope }

function pendingRequest(item: Envelope) {
  const { callback, effect, usage, output, check, review } = item.result
  return equal(callback, item.pin) && effect === "requested" && usage === "held" &&
    output === null && check === null && review === null
}

export async function preflight(input: unknown, current: Trusted, lookup: Lookup) {
  const parsed = envelope.safeParse(input)
  if (!parsed.success) throw new Error("Invalid envelope")
  const item = parsed.data
  if (!pendingRequest(item)) throw new Error("Expected a pending request")
  await authority(item, current)
  if (lookup.status === "unknown") return "reconcile"
  if (lookup.status === "new") return "eligible"
  const prior = envelope.safeParse(lookup.prior)
  if (!prior.success || !equal(item.pin, prior.data.pin) || !equal(item.pin, prior.data.result.callback)) throw new Error("Conflicting retry")
  await authority(prior.data, current)
  verdict(prior.data, current)
  return prior.data.result.effect === "observed" && prior.data.result.usage === "settled" ? "replay" : "reconcile"
}

function sameReview(item: Envelope, trusted: Trusted) {
  const review = item.result.review
  return review && review.principal === trusted.reviewer && review.principal !== item.actor &&
    review.event === trusted.events.review && review.rationaleRef === trusted.events.rationaleRef && review.verdict === trusted.events.verdict &&
    ![item.instruction.event, item.approval.event].includes(review.event)
}

function verdict(item: Envelope, trusted: Trusted) {
  const { output, check, review, effect, usage, callback } = item.result
  if (!equal(callback, item.pin)) throw new Error("Delayed or unrelated callback")
  if (effect === "observed" && !equal([output, check], [trusted.output, trusted.check])) throw new Error("Unverified result")
  if (!review) return "unreviewed"
  if (!sameReview(item, trusted)) throw new Error("Reviewer mismatch")
  if (effect !== "observed" || usage !== "settled" ||
    review.result !== output || review.check !== check) throw new Error("Unverified result")
  return review.verdict
}

// Historical facts must come from the independent custodian. Inspection and
// export require their own *current* access decision and never return a grant.
const permission = z.strictObject({
  tenant: id, inspect: z.boolean(), export: z.boolean(), content: z.enum(["present", "redacted", "deleted"]),
})
export type Access = z.infer<typeof permission>
function distinctEvents([item, later]: Episode) {
  const events = [item.instruction.event, item.approval.event, later.event]
  if (item.result.review) events.push(item.result.review.event)
  return new Set(events).size === events.length
}

// Aliases belong to verified principals, never to the role slot. Two roles
// held by one principal must remain visibly the same after redaction.
const aliases = new Map([
  ["director", "fixture-director"], ["owner", "fixture-owner"], ["approver", "fixture-approver"],
  ["builder", "fixture-builder"], ["reviewer", "fixture-reviewer"], ["editor", "fixture-editor"],
])
function alias(principal: string) {
  const value = aliases.get(principal)
  if (!value) throw new Error("Unknown fixture principal")
  return value
}

function roles(item: Envelope, later: Episode[1]) {
  const review = item.result.review
  return {
    director: alias(item.instruction.principal), authorizer: alias(item.grant.authority),
    approver: alias(item.approval.principal), steering: alias(later.principal),
    executor: item.result.effect === "observed" ? alias(item.actor) : "unknown",
    reviewer: review ? alias(review.principal) : "unknown",
    acceptor: review?.verdict === "accept" ? alias(review.principal) : "unknown",
  }
}

function related(original: Envelope["pin"], later: Episode[1], other: Episode[2], trusted: Trusted) {
  return later.parent === original.operation && later.principal === trusted.steer && later.event === trusted.events.steer &&
    other.tenant === original.tenant && other.operation !== original.operation && other.turn !== original.turn &&
    other.attempt !== original.attempt && other.generation !== original.generation
}

export async function inspect(rows: Episode, history: { anchor: string; trusted: Trusted }, access: Access, action: "inspect" | "export") {
  const { trusted } = history
  const decision = permission.safeParse(access)
  if (!decision.success || !["inspect", "export"].includes(action) ||
    !decision.data[action] || decision.data.tenant !== trusted.pin.tenant) throw new Error("Access denied")
  if (checkpoint(rows) !== history.anchor) throw new Error("Receipt commitment mismatch")
  const [item, later, other] = episode.parse(rows)
  await authority(item, trusted)
  if (!related(item.pin, later, other, trusted) || !distinctEvents(rows)) throw new Error("Unrelated event")
  const historicalVerdict = verdict(item, trusted)
  return {
    source: "proposed synthetic contract", historicalVerdict, effect: item.result.effect, usage: item.result.usage,
    ...(action === "inspect" ? { turnID: item.pin.turn, policyRevision: item.grant.policy } : {}),
    content: decision.data.content, canRecheckContent: decision.data.content === "present", grantsAuthority: false,
    attribution: roles(item, later),
  }
}
