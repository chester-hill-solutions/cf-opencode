import { z } from "zod"
import type { ConversationState } from "../src/state"
import { consistentOwner } from "../src/recovery"
import { turnByID } from "../src/turns"
import { isEmbeddedSessionOwnerMetadata, SESSION_OWNER_KEY } from "../src/conversation/session-owner"
import type { ConversationTransactionStorage } from "../src/conversation/mutation"

// A single uncertain create in the scoped conversation ledger. Only a future
// issuer may write this row. Never infer Podman ownership from a QEMU claim,
// Docker journal, current controller lease or the inventory itself.
export const PODMAN_CREATE_INTENT = "standalone:podman-create:v1"
const identity = z.strictObject({
  executionID: z.uuid().lowercase(),
  generation: z.string().regex(/^[1-9][0-9]{0,19}$/),
  imageDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
})
const ownerID = z.string().min(1).max(256)
const createIntent = identity.extend({
  phase: z.literal("create_requested"), epoch: z.int().nonnegative(),
  turnID: ownerID, sessionID: ownerID, operationID: ownerID,
})
const observation = identity.extend({ containerID: z.string().regex(/^[0-9a-f]{64}$/) })
export type PodmanInventory = (executionID: string) => Promise<unknown>
type Discovery = { status: "disabled" | "quarantined" } | { status: "observed"; containerID: string }

function matchesOwner(state: ConversationState, intent: z.infer<typeof createIntent>) {
  return state.phase === "running" && state.turnID === intent.turnID && state.sessionID === intent.sessionID &&
    state.budgetReservation?.reservationID === intent.operationID && state.budgetReservation.dispatched === true &&
    consistentOwner(state) && !turnByID(state, intent.turnID)?.cancellation?.requested
}

async function currentIntent(storage: ConversationTransactionStorage) {
  return storage.transaction(async tx => {
    const intent = createIntent.parse(await tx.get(PODMAN_CREATE_INTENT))
    const state = await tx.get<ConversationState>("state")
    if (!state || state.lifecycleJobsSealed || await tx.get("lifecycleJobsSealed") ||
      !isEmbeddedSessionOwnerMetadata(SESSION_OWNER_KEY, await tx.get(SESSION_OWNER_KEY)) ||
      intent.epoch !== await tx.get("conversationJobEpoch")) return
    return matchesOwner(state, intent) ? intent : undefined
  })
}

async function discover(storage: ConversationTransactionStorage, inventory: PodmanInventory): Promise<Discovery> {
  const intent = await currentIntent(storage)
  if (!intent) return { status: "quarantined" }
  const [candidate] = z.tuple([observation]).parse(await inventory(intent.executionID))
  if (candidate.executionID !== intent.executionID || candidate.generation !== intent.generation ||
    candidate.imageDigest !== intent.imageDigest ||
    JSON.stringify(await currentIntent(storage)) !== JSON.stringify(intent)) return { status: "quarantined" }
  return { status: "observed", containerID: candidate.containerID }
}

function sameActiveOwner(current: ConversationState, observed: ConversationState): boolean {
  return current.phase === observed.phase && (current.phase === "running" || current.phase === "settling") &&
    current.turnID === observed.turnID && current.sessionID === observed.sessionID &&
    current.budgetReservation?.reservationID === observed.budgetReservation?.reservationID &&
    current.budgetReservation?.dispatched === true
}

/** Shared local fence for verified native starts and terminal turn settlement. */
export function createStandaloneNativeLifecycle(input: {
  store: { get(): Promise<ConversationState> }
  storage?: ConversationTransactionStorage
  current?(): boolean
  pendingNativeJob?(owner: { turnID: string; sessionID: string; operationID: string }): Promise<boolean>
}) {
  let tail: Promise<unknown> = Promise.resolve()
  const withFence = <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task, task)
    tail = run.then(() => undefined, () => undefined)
    return run
  }

  async function terminalFence(state: ConversationState, continueTerminal: () => Promise<boolean>): Promise<boolean> {
    return withFence(async () => {
      const current = await input.store.get()
      if (!sameActiveOwner(current, state) || !current.turnID || !current.sessionID || !current.budgetReservation?.reservationID) return false
      if (input.pendingNativeJob && await input.pendingNativeJob({ turnID: current.turnID, sessionID: current.sessionID,
        operationID: current.budgetReservation.reservationID })) return false
      // Keep this fence over delivery and durable settlement, but never over a SQL transaction.
      return continueTerminal()
    })
  }

  // Host-only observation. No result authorizes start, cleanup or settlement.
  async function discoverNativeCreate(inventory?: PodmanInventory): Promise<Discovery> {
    if (!inventory) return { status: "disabled" }
    const storage = input.storage
    if (!storage || !input.current) return { status: "quarantined" }
    const current = input.current
    try {
      return await withFence(async (): Promise<Discovery> => {
        if (!current()) return { status: "quarantined" }
        const result = await discover(storage, inventory)
        return current() ? result : { status: "quarantined" }
      })
    } catch { return { status: "quarantined" } }
  }

  return { withFence, terminalFence, discoverNativeCreate }
}

export type StandaloneNativeLifecycle = ReturnType<typeof createStandaloneNativeLifecycle>
