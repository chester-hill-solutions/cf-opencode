import { z } from "zod"
import type { Env } from "../env"
import type { ConversationState, ConversationStore, KeyValueStorage } from "../state"
import { parseConversationKey } from "../tenancy"
import { archivedReceipt, keyFingerprint } from "../turn-receipts"
import { publicTurn, reconcileLostQueueTurn, TURN_KEY_WINDOW_MS, type TurnRecord } from "../turns"
import { fingerprintReference, recentRequestLimit, recentRequests } from "../recent-requests"
import { rememberCandidate } from "../recent-request-index"

const hash = z.string().regex(/^[0-9a-f]{64}$/)
const lookup = z.strictObject({ creator: hash, fingerprints: z.array(hash).min(1).max(recentRequestLimit) })

/** Candidates carry no authority. The first committed turn or receipt must still match. */
export function recordCandidate(env: Env, conversation: string | undefined, creator: string, key: string) {
  const agent = parseConversationKey(conversation)
  if (!conversation || !agent) throw new Error("Missing conversation identity")
  return rememberCandidate(env, agent, hash.parse(creator), conversation, keyFingerprint(key))
}

function retainedByFingerprint(state: ConversationState) {
  const keys = new Map(Object.entries(state.turnKeys ?? {}).map(([key, entry]) => [entry.turnID, key]))
  const retained = new Map<string, TurnRecord>()
  for (const turn of state.turns ?? []) {
    const key = keys.get(turn.id)
    const fingerprint = turn.replayKey?.fingerprint ?? (key && keyFingerprint(key))
    if (fingerprint) retained.set(fingerprint, reconcileLostQueueTurn(state, turn))
  }
  return retained
}

/** The legacy state endpoint returns detailed turns. Keep private source bindings out. */
export function withoutCreators(state: ConversationState) {
  if (!state.turns) return state
  const turns = state.turns.map(({ browserCreator: _private, slackHistorySource: _source, observedOutcome: _outcome, ...visible }) => visible)
  return { ...state, turns }
}

/** A private, passive DO projection. Never fetch reply content or update lastSeenAt. */
export async function recentProjection(request: Request, conversation: string | undefined, store: ConversationStore, storage: KeyValueStorage) {
  if (request.method !== "POST" || !conversation) return new Response(null, { status: 400 })
  const [body, state] = await Promise.all([request.json(), store.get()])
  const { creator, fingerprints } = lookup.parse(body)
  const retained = retainedByFingerprint(state)
  const now = Date.now()
  const rows = await Promise.all(fingerprints.map(async fingerprint => {
    const turn = retained.get(fingerprint) ?? await archivedReceipt(storage, fingerprint)
    if (!turn || turn.browserCreator !== creator || turn.delivery !== "queue" || now - turn.acceptedAt >= TURN_KEY_WINDOW_MS) return
    const reference = await fingerprintReference(conversation, fingerprint)
    const completion = state.turnCompletion?.turnID === turn.id ? state.turnCompletion : undefined
    const visible = publicTurn(turn, { completion })
    return { reference, acceptedAt: visible.acceptedAt, state: visible.state }
  }))
  return Response.json(recentRequests.parse({ requests: rows.filter(Boolean), limited: false }))
}
