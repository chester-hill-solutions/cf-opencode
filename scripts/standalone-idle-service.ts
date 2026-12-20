import type { StandaloneConversationStorage } from "./standalone-conversation-storage"
import { disposableHealthListener } from "./standalone-install/host"
import { watchLedgerActivity } from "./standalone-workspace-ledger"
import { boundWorkspaceTransaction, type WorkspaceOwnershipTurn } from "./standalone-workspace-ownership"
import { requireIdleScope } from "./standalone-idle-scope"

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
  const check = () => bound(turn, generation, () => !stopping, tx => requireIdleScope(tx, turn.sessionID))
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
