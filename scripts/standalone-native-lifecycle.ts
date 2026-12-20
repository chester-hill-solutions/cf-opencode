import { z } from "zod"
import { requireBinding } from "./standalone-workspace-ownership"
import type { StandaloneConversationStorage } from "./standalone-conversation-storage"
import type { ConversationState, KeyValueStorage } from "../src/state"
import { consistentOwner } from "../src/recovery"
import { turnByID } from "../src/turns"
import { isEmbeddedSessionOwnerMetadata, SESSION_OWNER_KEY } from "../src/conversation/session-owner"
import type { ConversationTransactionStorage } from "../src/conversation/mutation"

// A single uncertain create in the scoped conversation ledger. Only an explicitly
// configured host may record this row. Never infer Podman ownership from a QEMU claim,
// Docker journal, current controller lease or the inventory itself.
export const PODMAN_CREATE_INTENT = "standalone:podman-create:v1"
const identity = z.strictObject({
  executionID: z.uuid().lowercase(),
  generation: z.string().regex(/^[1-9][0-9]{0,19}$/),
  imageDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
})
const ownerID = z.string().min(1).max(256)
const createIntent = identity.extend({
  stowWorkspaceID: z.string().regex(/^[A-Za-z0-9_.:-]{1,256}$/), stowRevision: z.uuid().lowercase(),
  planDigest: identity.shape.imageDigest,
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

type Intent = z.infer<typeof createIntent>
export type PodmanAuthorization = () => Intent | undefined
type Recording = "disabled" | "recorded" | "unchanged" | "quarantined"

async function authorized(tx: KeyValueStorage, intent: Intent) {
  const state = await tx.get<ConversationState>("state")
  return !!state && !state.lifecycleJobsSealed && !await tx.get("lifecycleJobsSealed") &&
    isEmbeddedSessionOwnerMetadata(SESSION_OWNER_KEY, await tx.get(SESSION_OWNER_KEY)) &&
    intent.epoch === await tx.get("conversationJobEpoch") && matchesOwner(state, intent)
}

// Only the trusted host supplies the verified Stow selection and pinned plan.
// The caller cannot choose or replace any field. Never refresh an old intent
// from a new reader lease, even when its turn is still running.
async function record(handle: StandaloneConversationStorage, current: () => boolean,
  authorize: PodmanAuthorization, intent: Intent): Promise<Recording> {
  const expected = JSON.stringify(intent)
  const valid = () => current() && JSON.stringify(createIntent.parse(authorize())) === expected
  const fence = handle.fence
  return handle.transaction(async tx => {
    if (!valid() || !await authorized(tx, intent)) return "quarantined"
    const { turnID, sessionID, operationID } = intent
    const owner = await requireBinding(tx, fence, { turnID, sessionID, operationID })
    if (owner.state !== "active" || intent.generation !== String(fence.generation)) return "quarantined"
    const existing = await tx.get(PODMAN_CREATE_INTENT)
    if (existing !== undefined) {
      return JSON.stringify(createIntent.parse(existing)) === expected ? "unchanged" : "quarantined"
    }
    await tx.put(PODMAN_CREATE_INTENT, intent)
    return "recorded"
  }, valid, fence)
}

async function currentIntent(storage: ConversationTransactionStorage) {
  return storage.transaction(async tx => {
    const intent = createIntent.parse(await tx.get(PODMAN_CREATE_INTENT))
    return await authorized(tx, intent) ? intent : undefined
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
  handle?: StandaloneConversationStorage
  authorizePodman?: PodmanAuthorization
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

  async function recordNativeCreate(): Promise<Recording> {
    const { authorizePodman, handle, current } = input
    if (!authorizePodman) return "disabled"
    try {
      if (!handle || !current?.()) return "quarantined"
      const intent = createIntent.parse(authorizePodman())
      return await withFence(() => record(handle, current, authorizePodman, intent))
    } catch { return "quarantined" }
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

  return { withFence, terminalFence, recordNativeCreate, discoverNativeCreate }
}

export type StandaloneNativeLifecycle = ReturnType<typeof createStandaloneNativeLifecycle>
