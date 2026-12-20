import { z } from "zod"
import { isEmbeddedSessionOwnerMetadata, SESSION_OWNER_KEY } from "../src/conversation/session-owner"
import { requireQuiet } from "./standalone-checkpoint"
import type { StandaloneConversationStorage, StandaloneConversationTransaction } from "./standalone-conversation-storage"
import { disposableHealthListener } from "./standalone-install/host"
import { watchLedgerActivity } from "./standalone-workspace-ledger"
import { WORKSPACE_LIFECYCLE_OWNER_KEY, WORKSPACE_LIFECYCLE_PENDING_INDEX_META_KEY } from "./standalone-workspace-lifecycle"
import { boundWorkspaceTransaction, WORKSPACE_OWNERSHIP_BINDING_KEY, type WorkspaceOwnershipTurn } from "./standalone-workspace-ownership"

// Only a disposable health service with no native session, business history
// or external effects. Unknown rows (including future intent types) veto stop.
const allowed = new Set([
  "state", SESSION_OWNER_KEY, WORKSPACE_LIFECYCLE_OWNER_KEY,
  WORKSPACE_OWNERSHIP_BINDING_KEY, WORKSPACE_LIFECYCLE_PENDING_INDEX_META_KEY,
])
const emptySession = z.strictObject({
  phase: z.literal("idle"), sessionID: z.string().min(1),
  pending: z.strictObject({}).optional(), seen: z.tuple([]).optional(), queue: z.tuple([]).optional(),
})

async function quiet(tx: StandaloneConversationTransaction, sessionID: string) {
  emptySession.parse(await requireQuiet(tx, sessionID))
  const rows = await tx.list({ limit: allowed.size + 1 })
  if (!isEmbeddedSessionOwnerMetadata(SESSION_OWNER_KEY, rows.get(SESSION_OWNER_KEY)) ||
    [...rows.keys()].some(key => !allowed.has(key))) throw new Error("Unverified disposable scope")
}

/** Host-only, one instance. Neither an HTTP shutdown route nor a container:idle handler. */
export async function openDisposableIdleService(handle: StandaloneConversationStorage, owner: WorkspaceOwnershipTurn, idleMs: number) {
  if (!Number.isSafeInteger(idleMs) || idleMs < 1) throw new Error("Invalid idle interval")
  const turn = { ...owner }
  const { fence } = handle
  const bound = boundWorkspaceTransaction(handle, fence)
  const generation = String(fence.generation)
  const serviceID = crypto.randomUUID()
  let activity = 0
  let stopping: Promise<void> | undefined
  const check = () => bound(turn, generation, () => !stopping, tx => quiet(tx, turn.sessionID))
  await check()
  const listener = await disposableHealthListener(() => { activity++ })
  const dispose = () => stopping ??= listener.stop()

  async function arm() {
    const before = activity
    const proof = check()
    // Register synchronously after submission, before the first ledger read.
    const unchanged = watchLedgerActivity(fence)
    await proof
    const deadline = performance.now() + idleMs
    const valid = () => !stopping && before === activity && !listener.busy()
    if (!valid() || !unchanged()) throw new Error("Service activity changed")
    return async function closeIfIdle() {
      if (performance.now() < deadline || !valid() || !unchanged()) return
      const final = check()
      const stillQuiet = watchLedgerActivity(fence)
      await final
      // No await between the final veto and graceful stop of this exact listener.
      if (!valid() || !stillQuiet()) return
      await dispose()
      return { serviceID, generation, ...turn }
    }
  }

  return { origin: listener.origin, serviceID, arm, [Symbol.asyncDispose]: dispose }
}
