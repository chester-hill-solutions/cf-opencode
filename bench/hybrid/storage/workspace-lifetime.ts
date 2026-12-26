// Single workspace per disposable database; only this controller dispatches tool writes.
import type { StandaloneLedgerTransaction as Tx } from "../../../scripts/standalone-workspace-ledger"

type Store = { transaction<T>(run: (tx: Tx) => Promise<T>): Promise<T> }
type Owner = { generation: number; state: "active" | "draining" | "released" }
export const ownerKey = "fixture:workspace-owner"

export function acquire(store: Store, previous: number) {
  return store.transaction(async tx => {
    const current = await tx.get<Owner>(ownerKey)
    if ((current?.generation ?? 0) !== previous) throw new Error("stale generation")
    const owner: Owner = { generation: previous + 1, state: current?.state ?? "active" }
    await tx.put(ownerKey, owner)
    return owner
  })
}

export function bind(store: Store, generation: number, disconnect: () => void) {
  function guarded<T>(run: (tx: Tx, owner: Owner) => Promise<T>) {
    return store.transaction(async tx => {
      const owner = await tx.get<Owner>(ownerKey)
      if (!owner || owner.generation !== generation) throw new Error("stale generation")
      return run(tx, owner)
    })
  }

  // The tool only persists validated committed/conflict receipts. Keep
  // receipts and indexes after releasing access to the workspace itself.
  async function drain(tx: Tx, owner: Owner) {
    const edits = await tx.list<{ result?: { status: string } }>({ prefix: "workspace-tool:v1:" })
    const pending = [...edits.values()].some(({ result }) =>
      result?.status !== "committed" && result?.status !== "conflict")
    const state = pending ? "draining" : "released"
    await tx.put(ownerKey, { ...owner, state })
    return state
  }

  return {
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
        // A failed commit must leave recovery connected.
        if (released) disconnect()
        return result
      },
    },
    // Serialize handoff with dispatch, not just with intent validation.
    effect<T>(write: () => Promise<T>) {
      return guarded(async (_, owner) => {
        if (owner.state !== "active") throw new Error("workspace closing")
        return write()
      })
    },
  }
}
