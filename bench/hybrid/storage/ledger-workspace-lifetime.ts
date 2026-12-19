// Fixture workspace lifecycle layered on the production #457/#819 standalone
// ledger owner/fence seam. The production ledger supplies the owner generation,
// owner nonce, exclusive lease and expectedFence rejection; this module only
// records the fixture's active/draining/released workspace state keyed to that
// production fence so stale handles fail before dispatch.
import type { StandaloneLedgerTransaction as Tx } from "../../../scripts/standalone-workspace-ledger"
import {
  StandaloneLedgerStaleGenerationError, type StandaloneLedgerFence,
} from "../../../scripts/standalone-workspace-ledger"

type Store = {
  readonly fence: StandaloneLedgerFence
  transaction<T>(
    run: (tx: Tx) => Promise<T>, current?: () => boolean, expectedFence?: StandaloneLedgerFence,
  ): Promise<T>
}
export type LedgerWorkspaceOwner = {
  generation: number
  ownerNonce: string
  state: "active" | "draining" | "released"
}
export const ownerKey = "fixture:ledger-workspace-owner"

function checkedFence(fence: StandaloneLedgerFence): StandaloneLedgerFence {
  if (!Number.isSafeInteger(fence.generation) || fence.generation < 1 ||
    typeof fence.ownerNonce !== "string" || fence.ownerNonce.length === 0) {
    throw new TypeError("Standalone ledger fence is invalid")
  }
  return { generation: fence.generation, ownerNonce: fence.ownerNonce }
}

/** Record the current production ledger fence as the workspace owner. A
 * reopened ledger allocates its next generation through the production lease. */
export function acquireLedgerWorkspace(store: Store): Promise<LedgerWorkspaceOwner> {
  const fence = checkedFence(store.fence)
  return store.transaction(async tx => {
    const current = await tx.get<LedgerWorkspaceOwner>(ownerKey)
    if (current && (current.generation > fence.generation ||
      (current.generation === fence.generation && current.ownerNonce !== fence.ownerNonce))) {
      throw new StandaloneLedgerStaleGenerationError()
    }
    const owner: LedgerWorkspaceOwner = {
      ...fence, state: current?.state ?? "active",
    }
    await tx.put(ownerKey, owner)
    return owner
  }, undefined, fence)
}

/** Bind tool dispatch and disposal to an exact production fence generation. */
export function bindLedgerWorkspace(
  store: Store, identity: Pick<LedgerWorkspaceOwner, "generation" | "ownerNonce">, disconnect: () => void,
) {
  const fence = checkedFence(identity)
  function guarded<T>(run: (tx: Tx, owner: LedgerWorkspaceOwner) => Promise<T>) {
    return store.transaction(async tx => {
      const owner = await tx.get<LedgerWorkspaceOwner>(ownerKey)
      if (!owner || owner.generation !== fence.generation || owner.ownerNonce !== fence.ownerNonce) {
        throw new StandaloneLedgerStaleGenerationError()
      }
      return run(tx, owner)
    }, undefined, fence)
  }

  async function drain(tx: Tx, owner: LedgerWorkspaceOwner) {
    const edits = await tx.list<{ result?: { status: string } }>({ prefix: "workspace-tool:v1:" })
    const pending = [...edits.values()].some(({ result }) =>
      result?.status !== "committed" && result?.status !== "conflict")
    const state = pending ? "draining" : "released"
    await tx.put(ownerKey, { ...owner, state })
    return state
  }

  return {
    fence,
    status: () => guarded(async (_, owner) => owner.state),
    async dispose() {
      const transition = await guarded(async (tx, owner) =>
        owner.state === "released" ? undefined : drain(tx, owner))
      if (transition === "released") disconnect()
      return transition ?? "released"
    },
    ledger: {
      async transaction<T>(callback: (tx: Pick<Tx, "get" | "put">) => Promise<T>) {
        const { result, released } = await guarded(async (tx, owner) => {
          const result = await callback({
            get: tx.get,
            async put(name, value) {
              if (owner.state === "released" || (owner.state === "draining" && await tx.get(name) === undefined)) {
                throw new Error("workspace closing")
              }
              await tx.put(name, value)
            },
          })
          const released = owner.state === "draining" && await drain(tx, owner) === "released"
          return { result, released }
        })
        if (released) disconnect()
        return result
      },
    },
    effect<T>(write: () => Promise<T>) {
      return guarded(async (_, owner) => {
        if (owner.state !== "active") throw new Error("workspace closing")
        return write()
      })
    },
  }
}
