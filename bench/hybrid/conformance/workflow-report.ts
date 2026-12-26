import { challenge, type Host, type Run } from "./contract"

const marker = "ABOITEAU_WORKFLOW_REPORT="
const transport = { worker: "workerd-self-fetch", bun: "bun-private-fetch-sqlite" } as const
const cases = {
  "last-budget-race-v1": { acceptedStatus: 200, deniedStatus: 429, heldUSD: 0.1, winnerPrompts: 1, deniedPrompts: 0 },
  "queued-cancel-before-claim-v1": { status: 202, turnState: "cancelled", queueCount: 0, admissionWake: false, accountingRows: 0, providerPrompts: 0 },
  "public-permission-once-v2": { retainedReply: true, foreignReplyDenied: true, turnState: "completed", usageRows: 1, settledReservations: 1, decisionReceipts: 1, providerPrompts: 1, replies: 1, liveGets: 1 },
  "public-permission-expired-v1": { firstStatus: 409, firstError: "not_pending", pendingCleared: true, decisionReceipts: 1, blockedNotPendingReceipts: 1, providerPrompts: 1, providerReplies: 0, usageRows: 0, settledReservations: 0, turnSettled: false, retryStatus: 404, retryError: "unknown request", restartRetryStatus: 404, restartRetryError: "unknown request", missingStatus: 404, missingError: "unknown request", authRefused: true, bodyRefused: true, foreignRefused: true },
  "public-permission-lost-ack-v1": { firstStatus: 503, firstError: "permission_dispatch_unknown", pendingRetainedAfterLost: true, unknownDispatchReceipts: 1, duplicateStatus: 409, duplicateError: "not_pending", pendingCleared: true, decisionReceipts: 1, blockedNotPendingReceipts: 0, providerPrompts: 1, providerReplies: 1, usageRows: 0, settledReservations: 0, turnSettled: false, retryStatus: 404, retryError: "unknown request", restartRetryStatus: 404, restartRetryError: "unknown request", missingStatus: 404, missingError: "unknown request", authRefused: true, bodyRefused: true, foreignRefused: true },
  "authenticated-turn-list-v1": { originalTurnVisible: true, stableAfterRestart: true, denied: true, foreignRejected: true, missingRejected: true, providerPrompts: 1 },
  "sse-reconnect-parity-v1": { replayExact: true, liveExactlyOnce: true, monotonicSeq: true, turnIDPreserved: true, expiredCursorReset: true, retainedReplayCount: 200, invalidRejected: true, foreignRejected: true, noPromptOrAccountingEffect: true },
  "queue-restart-drain-v1": { initialStatus: 202, initialQueuedTurns: 2, initialAdmissionWakes: 2, initialPrompts: 0, initialAccountingRows: 0, drainedPrompts: 2, settledUsageRows: 2, settledReservations: 2, unknownHolds: 0, replayExact: true, readParity: true, foreignDenied: true, promptsAfterReplay: 2, promptsAfterRestart: 2, accountingUnchangedAfterRestart: true },
} as const

type Result = {
  version: number
  scenario: string
  identity: { host: Host; tenant: string; conversationID: string }
}

// Only emit after all assertion and restart checks in the shared case return.
// Never forward a credential, conversation ID or raw runtime payload.
export function workflowLine<T extends Result>(encoded: string, result: T) {
  const { identity, version, scenario, ...observed } = result
  const host = identity.host
  const validID = host === "worker" ? /^[a-f0-9]{64}$/.test(identity.conversationID) :
    identity.conversationID.startsWith("tenant:default:agent:default:")
  if (!validID || identity.tenant !== "default" || version !== 1 || !Object.hasOwn(cases, scenario)) {
    throw Error("Unexpected workflow identity")
  }
  const expected = cases[scenario as keyof typeof cases]
  const values = Object.fromEntries(Object.keys(expected).map(key => [key, Reflect.get(observed, key)]))
  return line(challenge(encoded), host, scenario, values)
}

function line(run: Run, host: Host, scenario: string, effects: object) {
  return marker + JSON.stringify({ run, host, transport: transport[host], scenario, effects })
}

export function validateWorkflows(run: Run, host: Host, output: string) {
  const rows = output.split(/\r?\n/).filter(row => row.includes(marker))
  const entries = Object.entries(cases)
  if (!Object.hasOwn(transport, host) || rows.length !== entries.length ||
    !entries.every(([scenario, effects]) => rows.includes(line(run, host, scenario, effects)))) {
    throw Error("Missing or mismatched workflow evidence")
  }
  return { transport: transport[host], provider: "deterministic-local", cases }
}
