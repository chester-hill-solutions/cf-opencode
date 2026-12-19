// Shared #485 workspace lifecycle adapter over the production #457/#819
// standalone ledger owner/fence seam. The production ledger supplies the owner
// generation, owner nonce, exclusive lease and expectedFence rejection; this
// adapter records active/draining/released disposal state keyed to that exact
// fence so stale handles fail before dispatch or callbacks and write bounds
// stay explicit.
//
// Ledger write bounds:
// - acquire: 1 owner-row put in one ledger transaction.
// - status and active read-only ledger transactions: 0 ledger puts.
// - effect: 0 ledger puts; callback runs only while active and guarded.
// - ledger.transaction: callback writes plus at most 1 owner-row put when a
//   draining workspace observes its last pending receipt and releases.
// - dispose: 1 owner-row put when transitioning active/draining to draining or
//   released; idempotent when already released (0 writes, 0 disconnects).
// - drain scan reads at most WORKSPACE_LIFECYCLE_PENDING_LIST_LIMIT pending
//   workspace-tool rows and fails closed if the bound is exceeded.
import type { StandaloneLedgerTransaction as Tx } from "./standalone-workspace-ledger"
import {
  StandaloneLedgerStaleGenerationError, type StandaloneLedgerFence,
} from "./standalone-workspace-ledger"

export const WORKSPACE_LIFECYCLE_OWNER_KEY = "workspace-lifecycle:v1:owner"
export const WORKSPACE_LIFECYCLE_PENDING_PREFIX = "workspace-tool:v1:"
export const WORKSPACE_LIFECYCLE_PENDING_LIST_LIMIT = 256

export type WorkspaceLifecycleStore = {
  readonly fence: StandaloneLedgerFence
  transaction<T>(
    run: (tx: Tx) => Promise<T>, current?: () => boolean, expectedFence?: StandaloneLedgerFence,
  ): Promise<T>
}

export type WorkspaceLifecycleOwner = {
  generation: number
  ownerNonce: string
  state: "active" | "draining" | "released"
}

function checkedFence(fence: StandaloneLedgerFence): StandaloneLedgerFence {
  if (!Number.isSafeInteger(fence.generation) || fence.generation < 1 ||
    typeof fence.ownerNonce !== "string" || fence.ownerNonce.length === 0) {
    throw new TypeError("Standalone ledger fence is invalid")
  }
  return { generation: fence.generation, ownerNonce: fence.ownerNonce }
}

/** Record the current production ledger fence as the workspace owner. A
 * reopened ledger allocates its next generation through the production lease. */
export function acquireWorkspaceLifecycle(store: WorkspaceLifecycleStore): Promise<WorkspaceLifecycleOwner> {
  const fence = checkedFence(store.fence)
  return store.transaction(async tx => {
    const current = await tx.get<WorkspaceLifecycleOwner>(WORKSPACE_LIFECYCLE_OWNER_KEY)
    if (current && (current.generation > fence.generation ||
      (current.generation === fence.generation && current.ownerNonce !== fence.ownerNonce))) {
      throw new StandaloneLedgerStaleGenerationError()
    }
    const owner: WorkspaceLifecycleOwner = {
      ...fence, state: current?.state ?? "active",
    }
    await tx.put(WORKSPACE_LIFECYCLE_OWNER_KEY, owner)
    return owner
  }, undefined, fence)
}

/** Bind tool dispatch and disposal to an exact production fence generation. */
export function bindWorkspaceLifecycle(
  store: WorkspaceLifecycleStore,
  identity: Pick<WorkspaceLifecycleOwner, "generation" | "ownerNonce">,
  disconnect: () => void,
) {
  const fence = checkedFence(identity)
  function guarded<T>(run: (tx: Tx, owner: WorkspaceLifecycleOwner) => Promise<T>) {
    return store.transaction(async tx => {
      const owner = await tx.get<WorkspaceLifecycleOwner>(WORKSPACE_LIFECYCLE_OWNER_KEY)
      if (!owner || owner.generation !== fence.generation || owner.ownerNonce !== fence.ownerNonce) {
        throw new StandaloneLedgerStaleGenerationError()
      }
      return run(tx, owner)
    }, undefined, fence)
  }

  async function drain(tx: Tx, owner: WorkspaceLifecycleOwner) {
    const edits = await tx.list<{ result?: { status: string } }>({
      prefix: WORKSPACE_LIFECYCLE_PENDING_PREFIX, limit: WORKSPACE_LIFECYCLE_PENDING_LIST_LIMIT,
    })
    const pending = [...edits.values()].some(({ result }) =>
      result?.status !== "committed" && result?.status !== "conflict")
    const state = pending ? "draining" : "released"
    await tx.put(WORKSPACE_LIFECYCLE_OWNER_KEY, { ...owner, state })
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

export type WorkspaceLifecycleHandle = ReturnType<typeof bindWorkspaceLifecycle>
