// Shared #485 workspace lifecycle adapter over the production #457/#819
// standalone ledger owner/fence seam. The production ledger supplies the owner
// generation, owner nonce, exclusive lease and expectedFence rejection; this
// adapter records active/draining/released disposal state keyed to that exact
// fence so stale handles fail before dispatch or callbacks and write bounds
// stay explicit.
//
// Ledger write bounds:
// - acquire: 1 owner-row put plus pending-index metadata (and one index row per
//   legacy pending receipt on the first acquisition of an older ledger).
// - status, active read-only ledger transactions and read-only draining
//   transactions: 0 ledger puts. Read-only callbacks in draining state do not
//   run drain or rebuild metadata.
// - effect: 0 ledger puts; callback runs only while active and guarded.
// - ledger.transaction: callback writes plus matching pending-index puts or
//   deletes for workspace-tool receipts. When the callback wrote and the
//   workspace is draining, drain may remove stale index entries (writes) and
//   writes the owner row only when state changes to released.
// - dispose: owner-row put only when state changes (for example active to
//   draining or draining to released); drain may also remove stale index
//   entries. Idempotent when already released (0 writes, 0 disconnects).
// - drain reads at most WORKSPACE_LIFECYCLE_PENDING_LIST_LIMIT pending index
//   rows and fails closed above that bound; unrelated committed receipts are
//   not scanned. A legacy ledger without index metadata is rebuilt once from
//   at most WORKSPACE_LIFECYCLE_LEGACY_SCAN_LIMIT receipts during acquire or
//   the first mutating drain (dispose or a draining write transaction), never
//   during a read-only callback, and refuses closed above that bound.
// - The pending index is maintained only through the bound handle ledger put
//   wrapper. Direct raw production-ledger writes under workspace-tool:v1:
//   bypass index maintenance, so lifecycle handles are the receipt-write
//   boundary.
import type { StandaloneLedgerTransaction as Tx } from "./standalone-workspace-ledger"
import {
  StandaloneLedgerStaleGenerationError, type StandaloneLedgerFence,
} from "./standalone-workspace-ledger"

export const WORKSPACE_LIFECYCLE_OWNER_KEY = "workspace-lifecycle:v1:owner"
export const WORKSPACE_LIFECYCLE_PENDING_PREFIX = "workspace-tool:v1:"
export const WORKSPACE_LIFECYCLE_PENDING_INDEX_PREFIX = "workspace-lifecycle:v1:pending:"
export const WORKSPACE_LIFECYCLE_PENDING_INDEX_META_KEY = "workspace-lifecycle:v1:pending-meta"
export const WORKSPACE_LIFECYCLE_PENDING_LIST_LIMIT = 256
export const WORKSPACE_LIFECYCLE_LEGACY_SCAN_LIMIT = 1000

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

function pendingReceipt(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return true
  const result = (value as { result?: unknown }).result
  if (typeof result !== "object" || result === null || Array.isArray(result)) return true
  const status = (result as { status?: unknown }).status
  return status !== "committed" && status !== "conflict"
}

function pendingIndexKey(receiptKey: string): string {
  const key = WORKSPACE_LIFECYCLE_PENDING_INDEX_PREFIX + receiptKey
  if (key.length > 4096) throw new Error("Workspace lifecycle receipt key exceeds the index bound")
  return key
}

function pendingIndexEntry(receiptKey: string) {
  return { version: 1, key: receiptKey }
}

function validPendingIndexMeta(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return record.version === 1 && Object.keys(record).length === 1
}

/** Rebuild the pending index once for ledgers created before it existed. Only
 * called from mutating lifecycle transactions, never from read-only paths. */
async function ensurePendingIndex(tx: Tx): Promise<void> {
  const meta = await tx.get<unknown>(WORKSPACE_LIFECYCLE_PENDING_INDEX_META_KEY)
  if (meta !== undefined) {
    if (!validPendingIndexMeta(meta)) throw new Error("Workspace lifecycle pending index metadata is malformed")
    return
  }
  let edits: Map<string, unknown>
  try {
    edits = await tx.list<unknown>({
      prefix: WORKSPACE_LIFECYCLE_PENDING_PREFIX, limit: WORKSPACE_LIFECYCLE_LEGACY_SCAN_LIMIT,
    })
  } catch (error) {
    throw new Error("Workspace lifecycle pending index rebuild exceeds the legacy receipt scan bound", { cause: error })
  }
  for (const [key, value] of edits) {
    if (!pendingReceipt(value)) continue
    await tx.put(pendingIndexKey(key), pendingIndexEntry(key))
  }
  await tx.put(WORKSPACE_LIFECYCLE_PENDING_INDEX_META_KEY, { version: 1 })
}

export async function requirePendingIndex(tx: Tx): Promise<void> {
  if (!validPendingIndexMeta(await tx.get<unknown>(WORKSPACE_LIFECYCLE_PENDING_INDEX_META_KEY))) {
    throw new Error("Workspace lifecycle pending index metadata is missing or malformed")
  }
}

async function updatePendingIndex(tx: Tx, receiptKey: string, pending: boolean): Promise<void> {
  const indexKey = pendingIndexKey(receiptKey)
  if (pending) await tx.put(indexKey, pendingIndexEntry(receiptKey))
  else await tx.delete(indexKey)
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
      ...fence, state: current?.state === "draining" ? "draining" : "active",
    }
    await tx.put(WORKSPACE_LIFECYCLE_OWNER_KEY, owner)
    await ensurePendingIndex(tx)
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

  async function listPendingIndex(tx: Tx) {
    try {
      return await tx.list<unknown>({
        prefix: WORKSPACE_LIFECYCLE_PENDING_INDEX_PREFIX, limit: WORKSPACE_LIFECYCLE_PENDING_LIST_LIMIT,
      })
    } catch (error) {
      throw new Error("Workspace lifecycle pending receipts exceed the 256-entry bound", { cause: error })
    }
  }

  function indexedReceiptKey(indexKey: string, entry: unknown): string {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new Error("Workspace lifecycle pending index is malformed")
    }
    const record = entry as Record<string, unknown>
    const receiptKey = record.key
    if (record.version !== 1 || typeof receiptKey !== "string" ||
      !receiptKey.startsWith(WORKSPACE_LIFECYCLE_PENDING_PREFIX) || pendingIndexKey(receiptKey) !== indexKey) {
      throw new Error("Workspace lifecycle pending index is malformed")
    }
    return receiptKey
  }

  async function drain(tx: Tx, owner: WorkspaceLifecycleOwner) {
    await requirePendingIndex(tx)
    const indexed = await listPendingIndex(tx)
    let pending = false
    for (const [indexKey, entry] of indexed) {
      const receiptKey = indexedReceiptKey(indexKey, entry)
      const receipt = await tx.get<unknown>(receiptKey)
      if (receipt === undefined || !pendingReceipt(receipt)) {
        await tx.delete(indexKey)
        continue
      }
      pending = true
    }
    const state = pending ? "draining" : "released"
    if (owner.state !== state) await tx.put(WORKSPACE_LIFECYCLE_OWNER_KEY, { ...owner, state })
    return state
  }

  async function drainMutated(tx: Tx, owner: WorkspaceLifecycleOwner) {
    await ensurePendingIndex(tx)
    return drain(tx, owner)
  }

  return {
    fence,
    status: () => guarded(async (_, owner) => owner.state),
    async dispose() {
      const transition = await guarded(async (tx, owner) =>
        owner.state === "released" ? undefined : drainMutated(tx, owner))
      if (transition === "released") disconnect()
      return transition ?? "released"
    },
    ledger: {
      async transaction<T>(callback: (tx: Pick<Tx, "get" | "put" | "list">) => Promise<T>) {
        const { result, released } = await guarded(async (tx, owner) => {
          let changed = false
          const result = await callback({
            get: tx.get,
            list: tx.list,
            async put(name, value) {
              if (owner.state === "released" || (owner.state === "draining" && await tx.get(name) === undefined)) {
                throw new Error("workspace closing")
              }
              await tx.put(name, value)
              changed = true
              if (name.startsWith(WORKSPACE_LIFECYCLE_PENDING_PREFIX)) {
                await updatePendingIndex(tx, name, pendingReceipt(value))
              }
            },
          })
          const released = owner.state === "draining" && changed && await drainMutated(tx, owner) === "released"
          return { result, released }
        })
        if (released) disconnect()
        return result
      },
    },
    effect<T>(write: (tx: Tx, owner: WorkspaceLifecycleOwner) => Promise<T>) {
      return guarded(async (tx, owner) => {
        if (owner.state !== "active") throw new Error("workspace closing")
        return write(tx, owner)
      })
    },
  }
}

export type WorkspaceLifecycleHandle = ReturnType<typeof bindWorkspaceLifecycle>
