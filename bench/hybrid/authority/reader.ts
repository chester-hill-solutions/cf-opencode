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

type Selection = { turnID: string; intentDigest: string; steerDigest: string; generation: string }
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
  const { target, status, generation, digest } = b.data
  if (original.id !== selected.turnID || original.digest !== selected.intentDigest ||
    generation !== selected.generation || digest !== selected.steerDigest) throw new Error("Different operation")
  if (!sameInterval(original, target)) throw new Error("Different turn or interval")
  return {
    source: "current Worker synthetic episode", turn: original.state,
    steer: status, sameTurn: true, consumed: "unknown", usage: "unknown",
    director: "unknown", authorizer: "unknown", executor: "unknown", acceptor: "unknown",
    review: "unknown", effect: "unknown", authorizedNow: false,
  } as const
}
