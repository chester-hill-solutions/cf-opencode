import { createHash } from "node:crypto"
import { z } from "zod"

// Independent of ConversationStore and its replay response. Scope comes from
// the already selected object. The archive itself carries no tenant proof.
const time = z.int().nonnegative()
const turn = z.strictObject({
  id: z.string().min(1), digest: z.string().regex(/^[a-f0-9]{32}$/),
  delivery: z.literal("queue"), state: z.literal("completed"), acceptedAt: time,
  startedAt: time, finishedAt: time, admissionFailure: z.undefined(), cancellation: z.undefined(),
})
const steer = z.strictObject({
  schemaVersion: z.literal(1), generation: z.string().uuid(), digest: z.string().regex(/^[a-f0-9]{64}$/),
  delivery: z.literal("steer"), status: z.enum(["requested", "acknowledged"]),
  target: z.strictObject({
    turnID: z.string(), sessionID: z.string().min(1), runStartedAt: time,
    reservationID: z.string().min(1), requestedAt: time,
  }),
})

type Selection = { commitment: string; turnID: string; intentDigest: string; steerDigest: string; generation: string }
function sameInterval(original: z.infer<typeof turn>, target: z.infer<typeof steer>["target"]) {
  return target.turnID === original.id && target.runStartedAt === original.startedAt &&
    original.acceptedAt <= original.startedAt && original.startedAt <= target.requestedAt &&
    target.requestedAt <= original.finishedAt
}

export function inspectRetained(input: { submission: unknown; control: unknown }, selected: Selection) {
  const a = turn.safeParse(input.submission)
  const b = steer.safeParse(input.control)
  if (!a.success || !b.success) throw new Error("Missing or invalid receipt")
  const original = a.data
  const { target, status, generation, digest: steerDigest } = b.data
  if (original.id !== selected.turnID || original.digest !== selected.intentDigest ||
    generation !== selected.generation || steerDigest !== selected.steerDigest) throw new Error("Different operation")
  if (!sameInterval(original, target)) throw new Error("Different turn or interval")
  if (digest([input.submission, input.control]) !== selected.commitment) throw new Error("Receipt commitment mismatch")
  return {
    source: "current Worker synthetic episode", turn: original.state,
    steer: status, sameTurn: true, consumed: "unknown", usage: "unknown",
    director: "unknown", authorizer: "unknown", executor: "unknown", acceptor: "unknown",
    review: "unknown", effect: "unknown", authorizedNow: false,
  } as const
}


// Independent of the recovery projection. The observer retains this selection
// outside Work for the rehearsal, not as a durable external anchor.
const hash = z.string().regex(/^[0-9a-f]{64}$/)
const oid = z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/)
const subject = { objectiveID: z.string().min(1), objectiveRevision: z.int().positive(), turnID: z.string().min(1) }
const binding = { approvalSHA256: hash, bindingSHA256: hash }
const observation = z.strictObject({ tree: oid, workspace: hash, patch: hash, checker: hash, completed: z.boolean() })
const pin = z.strictObject({ assignment: hash, criteria: hash, checker: hash, publicKey: hash, base: oid, ...binding })
const check = observation.extend({
  assignment: hash, criteria: hash, pass: z.boolean(), signature: z.string().regex(/^[0-9a-f]{128}$/),
})
const seal = z.strictObject({
  ...subject, assignment: hash, criteria: hash, base: oid, proof: observation, passed: z.boolean(), ledgerSHA256: hash,
  knownUSD: z.number().nonnegative(), costUSD: z.number().nonnegative().nullable(), settledCalls: z.int().min(0).max(3),
  checkSHA256: hash, pinSHA256: hash, status: z.enum(["verified-local", "interrupted", "failed", "unsettled"]),
})
const snapshot = z.strictObject({
  schemaVersion: z.literal(1), ...subject, ...binding, assignment: hash, criteria: hash, base: oid,
  repository: z.string().min(1), branch: z.string().min(1), commit: oid, tree: oid, patch: hash,
  bytes: z.int().positive(), workspace: hash,
})
const head = z.object({
  schemaVersion: z.literal(1), objectiveID: z.string(), revision: z.int().positive(), creatorHash: hash,
  tenantID: z.string(), agentID: z.string(), subject: hash,
  repository: z.strictObject({ claimed: z.literal(true), approval: z.record(z.string(), z.unknown()) }),
})
const records = z.strictObject({ pin, check, seal, source: z.object({ snapshot }), head, admission: z.uuidv4() })
type Records = z.infer<typeof records>
export type TrustedVerifierIdentity = {
  checker: string
  publicKey: string
  status: "active" | "revoked"
}
const trustedVerifier = z.strictObject({ checker: hash, publicKey: hash, status: z.enum(["active", "revoked"]) })
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")

export function witness(value: unknown, checker: string, publicKey: string) {
  return digest(["private-source-v1", snapshot.parse(value), checker, publicKey])
}

function matchesAssignment({ pin, seal, source, check }: Records) {
  const same = (row: Pick<Records["pin"], "assignment" | "criteria" | "base">) =>
    row.assignment === pin.assignment && row.criteria === pin.criteria && row.base === pin.base
  return same(source.snapshot) && same(seal) && digest(pin) === seal.pinSHA256 && digest(check) === seal.checkSHA256
}

function matchesSource({ source: { snapshot: s }, pin, seal }: Records, expected: string) {
  return witness(s, pin.checker, pin.publicKey) === expected &&
    s.objectiveID === seal.objectiveID && s.objectiveRevision === seal.objectiveRevision &&
    s.turnID === seal.turnID && s.approvalSHA256 === pin.approvalSHA256 && s.bindingSHA256 === pin.bindingSHA256 &&
    s.tree === seal.proof.tree && s.patch === seal.proof.patch && s.workspace === seal.proof.workspace
}

function matchesApproval({ head, admission, pin, seal }: Records, scope: string) {
  const { approval } = head.repository
  return digest([head.tenantID, head.agentID, head.subject, approval.key]) === scope &&
    digest(approval) === pin.approvalSHA256 && head.creatorHash === approval.ownerHash &&
    approval.approvalID === admission && approval.turnID === seal.turnID &&
    approval.objectiveID === head.objectiveID && head.objectiveID === seal.objectiveID &&
    approval.objectiveRevision === seal.objectiveRevision && approval.criteriaSHA256 === pin.criteria
}

async function signedObservation({ pin, check, seal }: Records) {
  const { assignment, criteria, checker, tree, workspace, patch, pass, completed, signature } = check
  const message = JSON.stringify(["repository-check-v1", assignment, criteria, checker, tree, workspace, patch, pass, completed])
  const key = await crypto.subtle.importKey("raw", Buffer.from(pin.publicKey, "hex"), "Ed25519", false, ["verify"])
  const valid = await crypto.subtle.verify("Ed25519", key, Buffer.from(signature, "hex"), new TextEncoder().encode(message))
  return valid && assignment === pin.assignment && criteria === pin.criteria && checker === pin.checker &&
    pass === seal.passed && digest({ tree, workspace, patch, checker, completed }) === digest(seal.proof)
}

function accounting({ seal, check }: Records) {
  const { status, costUSD, knownUSD, settledCalls } = seal
  if (costUSD === null) return status === "unsettled"
  if (costUSD !== knownUSD || status === "unsettled") return false
  if (status === "interrupted") return true
  return settledCalls === 3 && check.completed && check.pass === (status === "verified-local")
}

export function requireVerifier(pin: Pick<TrustedVerifierIdentity, "checker" | "publicKey">, verifierInput: TrustedVerifierIdentity) {
  const verifier = trustedVerifier.parse(verifierInput)
  if (verifier.status !== "active") throw new Error("Verifier revoked")
  if (pin.checker !== verifier.checker || pin.publicKey !== verifier.publicKey) {
    throw new Error("Verifier substitution")
  }
}

function verifiedRecords(input: unknown, verifierInput: TrustedVerifierIdentity) {
  const parsed = records.safeParse(input)
  if (!parsed.success) throw new Error("Missing or malformed coding evidence")
  const rows = parsed.data
  requireVerifier(rows.pin, verifierInput)
  return rows
}

// Settings charges are checked separately by recovery. A result seal alone
// is not an independent observation of settlement or authorship.
export async function inspectCoding(input: unknown, expected: string, scope: string, verifierInput: TrustedVerifierIdentity) {
  const rows = verifiedRecords(input, verifierInput)
  const { check, seal } = rows
  if (!matchesApproval(rows, scope)) throw new Error("Different approval or scope")
  const headRevision = rows.head.revision
  if (headRevision < seal.objectiveRevision) throw new Error("Objective head predates approved revision")
  if (!matchesSource(rows, expected) || !matchesAssignment(rows)) throw new Error("Inconsistent coding evidence")
  const signatureValid = await signedObservation(rows)
  // The verifier can be revoked or replaced while WebCrypto checks the
  // retained signature. Revalidate the caller-supplied identity before result.
  requireVerifier(rows.pin, verifierInput)
  if (!signatureValid || !accounting(rows)) throw new Error("Inconsistent coding evidence")
  return {
    source: "private loopback retained rows", revision: seal.objectiveRevision,
    headRevision, historicalRevision: headRevision > seal.objectiveRevision, approval: "claimed creator-owner binding",
    effect: "historical signed patch observation", currentByteAvailability: "unknown",
    check: check.pass ? "passed" : "failed", completionClaim: check.completed,
    reportedStatus: seal.status, reportedUsage: seal.costUSD === null ? "unknown" : "priced",
    director: "unknown", authorizer: "unknown", executor: "unknown", acceptor: "unknown",
    accepted: false, grantsAuthority: false,
  } as const
}
