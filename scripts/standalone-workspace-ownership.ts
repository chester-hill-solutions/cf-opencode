// Production-shaped standalone workspace ownership seam (#464 / #485).
//
// Composes the production standalone ledger owner/fence/nonce with the shared
// #485 lifecycle adapter (scripts/standalone-workspace-lifecycle.ts). The
// ledger remains the single checked authority for owner generation and
// disposal state; this module adds:
// - a generation-bound admission turn binding stored in the same ledger,
// - guarded scoped edit/publish/commit hooks for the composer and workspace
//   tools (stale generation, wrong nonce, changed binding and draining/released
//   disposal refuse before any Stow fetch or write callback),
// - an admission record view and lifecycle gate for the standalone admission
//   host (lazy acquisition on admission/dispatch, drain/dispose on stop or
//   terminal resolution).
//
// This is local synthetic product-runtime wiring only. It does not create a
// deployed controller, transfer authority, or replace #456/#455/#452/#459.
import type { StandaloneConversationStorage, StandaloneConversationTransaction } from "./standalone-conversation-storage"
import type { StandaloneLedgerTransaction as Tx } from "./standalone-workspace-ledger"
import { StandaloneLedgerStaleGenerationError, type StandaloneLedgerFence } from "./standalone-workspace-ledger"
import {
  acquireWorkspaceLifecycle, bindWorkspaceLifecycle, WORKSPACE_LIFECYCLE_OWNER_KEY,
  type WorkspaceLifecycleHandle, type WorkspaceLifecycleOwner, type WorkspaceLifecycleStore,
} from "./standalone-workspace-lifecycle"

export const WORKSPACE_OWNERSHIP_BINDING_KEY = "workspace-ownership:v1:turn"
export const WORKSPACE_OWNERSHIP_SCHEMA_VERSION = 1
export const WORKSPACE_OWNERSHIP_LIMIT = 256

const READ_ONLY_ROUTES = new Set([
  "workspace-inspect",
  "workspace-head",
  "workspace-file",
  "workspace-read",
  "workspace-checkpoint",
  "workspace-export",
  "workspace-inspect-native-writer",
])

export type WorkspaceOwnershipState = "active" | "draining" | "released"

export type WorkspaceOwnershipTurn = {
  sessionID: string
  turnID: string
  operationID: string
}

export type WorkspaceOwnershipBinding = WorkspaceOwnershipTurn & {
  schemaVersion: 1
  generation: number
  ownerNonce: string
  boundAt: number
}

export type WorkspaceOwnershipAdmission = {
  schemaVersion: 1
  kind: "standalone-workspace-ownership"
  generation: number
  ownerNonce: string
  state: WorkspaceOwnershipState
  turn?: WorkspaceOwnershipTurn
}

export type WorkspaceFetch = { fetch(request: Request): Promise<Response> }

export type StandaloneWorkspaceOwnership = {
  readonly fence: StandaloneLedgerFence
  readonly handle: WorkspaceLifecycleHandle
  readonly ledger: WorkspaceLifecycleHandle["ledger"]
  status(): Promise<WorkspaceOwnershipState>
  readAdmission(): Promise<WorkspaceOwnershipAdmission>
  bindTurn(turn: WorkspaceOwnershipTurn): Promise<WorkspaceOwnershipBinding>
  effect<T>(run: (tx: Tx) => Promise<T>, turn?: WorkspaceOwnershipTurn): Promise<T>
  read<T>(run: (tx: Pick<Tx, "get" | "list">) => Promise<T>, turn?: WorkspaceOwnershipTurn): Promise<T>
  guardWorkspace(workspace: WorkspaceFetch, turn?: WorkspaceOwnershipTurn): WorkspaceFetch
  dispose(): Promise<"draining" | "released">
}

/** A bound operation carried a turn or owner generation that is no longer current. */
export class WorkspaceOwnershipBindingError extends Error {
  readonly code = "STANDALONE_WORKSPACE_BINDING_MISMATCH"

  constructor(message = "Workspace ownership binding differs from the current admitted owner. Inspect the original operation before retrying.", options?: ErrorOptions) {
    super(message, options)
    this.name = "WorkspaceOwnershipBindingError"
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function boundedID(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length < 1 || value.length > WORKSPACE_OWNERSHIP_LIMIT ||
    !/^[A-Za-z0-9_.:-]+$/.test(value)) {
    throw new TypeError("Workspace ownership " + label + " is invalid")
  }
  return value
}

function checkedTurn(turn: WorkspaceOwnershipTurn): WorkspaceOwnershipTurn {
  if (!record(turn) || Object.keys(turn).sort().join(",") !== "operationID,sessionID,turnID") {
    throw new TypeError("Workspace ownership turn binding is invalid")
  }
  return {
    sessionID: boundedID(turn.sessionID, "session ID"),
    turnID: boundedID(turn.turnID, "turn ID"),
    operationID: boundedID(turn.operationID, "operation ID"),
  }
}

function sameTurn(left: WorkspaceOwnershipTurn, right: WorkspaceOwnershipTurn): boolean {
  return left.sessionID === right.sessionID && left.turnID === right.turnID && left.operationID === right.operationID
}

function positiveInteger(value: unknown): boolean {
  return Number.isSafeInteger(value) && (value as number) >= 1
}

function nonNegativeInteger(value: unknown): boolean {
  return Number.isSafeInteger(value) && (value as number) >= 0
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0
}

function validBindingFields(value: Record<string, unknown>): boolean {
  return value.schemaVersion === WORKSPACE_OWNERSHIP_SCHEMA_VERSION && positiveInteger(value.generation) &&
    nonEmptyString(value.ownerNonce) && nonNegativeInteger(value.boundAt) &&
    typeof value.sessionID === "string" && typeof value.turnID === "string" && typeof value.operationID === "string"
}

function parseBinding(value: unknown): WorkspaceOwnershipBinding | undefined {
  if (value === undefined) return undefined
  if (!record(value) ||
    Object.keys(value).sort().join(",") !== "boundAt,generation,operationID,ownerNonce,schemaVersion,sessionID,turnID" ||
    !validBindingFields(value)) {
    throw new Error("Workspace ownership binding record is malformed")
  }
  return {
    schemaVersion: WORKSPACE_OWNERSHIP_SCHEMA_VERSION,
    generation: value.generation as number,
    ownerNonce: value.ownerNonce as string,
    ...checkedTurn({
      sessionID: value.sessionID as string, turnID: value.turnID as string, operationID: value.operationID as string,
    }),
    boundAt: value.boundAt as number,
  }
}

type Reader = { get<T = unknown>(key: string): Promise<T | undefined> }

async function requireOwner(tx: Reader, fence: StandaloneLedgerFence): Promise<WorkspaceLifecycleOwner> {
  const owner = await tx.get<WorkspaceLifecycleOwner>(WORKSPACE_LIFECYCLE_OWNER_KEY)
  if (!owner || owner.generation !== fence.generation || owner.ownerNonce !== fence.ownerNonce) {
    throw new StandaloneLedgerStaleGenerationError()
  }
  if (owner.state !== "active" && owner.state !== "draining" && owner.state !== "released") {
    throw new Error("Workspace lifecycle owner state is malformed")
  }
  return owner
}

async function requireBinding(tx: Reader, fence: StandaloneLedgerFence, turn?: WorkspaceOwnershipTurn): Promise<WorkspaceLifecycleOwner> {
  const owner = await requireOwner(tx, fence)
  if (!turn) return owner
  const expected = checkedTurn(turn)
  const binding = parseBinding(await tx.get<unknown>(WORKSPACE_OWNERSHIP_BINDING_KEY))
  if (!binding || binding.generation !== fence.generation || binding.ownerNonce !== fence.ownerNonce || !sameTurn(binding, expected)) {
    throw new WorkspaceOwnershipBindingError()
  }
  return owner
}

/** Reopen only the original operation, never replace a newer turn binding. */
export async function resumeWorkspaceBinding(tx: Tx, fence: StandaloneLedgerFence, turn: WorkspaceOwnershipTurn) {
  const owner = await requireOwner(tx, fence)
  const previous = parseBinding(await tx.get(WORKSPACE_OWNERSHIP_BINDING_KEY))
  if (owner.state !== "active" || !previous || !sameTurn(previous, checkedTurn(turn)) ||
    previous.generation > fence.generation ||
    (previous.generation === fence.generation && previous.ownerNonce !== fence.ownerNonce)) {
    throw new WorkspaceOwnershipBindingError()
  }
  if (previous.generation !== fence.generation) {
    await tx.put(WORKSPACE_OWNERSHIP_BINDING_KEY, { ...previous, ...fence, boundAt: Date.now() })
  }
}

export async function assertWorkspaceBinding(tx: Tx, fence: StandaloneLedgerFence, turn: WorkspaceOwnershipTurn) {
  const owner = await requireBinding(tx, fence, turn)
  if (owner.state !== "active") throw new WorkspaceOwnershipBindingError()
}

/** Check the existing binding inside the same scoped transaction as the write.
 * This never acquires ownership or binds a turn on behalf of the caller. */
export function boundWorkspaceTransaction(handle: StandaloneConversationStorage, fence = handle.fence) {
  return async <T>(turn: WorkspaceOwnershipTurn, generation: string, current: () => boolean,
    run: (tx: StandaloneConversationTransaction) => Promise<T>) => handle.transaction(async tx => {
    await assertWorkspaceBinding(tx, fence, turn)
    if (generation !== String(fence.generation)) throw new WorkspaceOwnershipBindingError()
    return run(tx)
  }, current, fence)
}

function routeName(request: Request): string {
  const pathname = new URL(request.url).pathname
  const segments = pathname.split("/").filter(Boolean)
  return segments[segments.length - 1] ?? ""
}

/** Open the production-shaped admission ownership record over a checked ledger store.
 * Acquisition writes the lifecycle owner row and pending-index metadata through the
 * shared adapter; reads and guarded effects remain zero-write on the ledger. */
export async function openStandaloneWorkspaceOwnership(
  store: WorkspaceLifecycleStore,
  options: { disconnect?: () => void; now?: () => number } = {},
): Promise<StandaloneWorkspaceOwnership> {
  const owner = await acquireWorkspaceLifecycle(store)
  const fence: StandaloneLedgerFence = Object.freeze({ generation: owner.generation, ownerNonce: owner.ownerNonce })
  const handle = bindWorkspaceLifecycle(store, fence, () => options.disconnect?.())
  const now = options.now ?? Date.now

  const ownership: StandaloneWorkspaceOwnership = {
    fence,
    handle,
    ledger: handle.ledger,
    status: () => handle.status(),
    async readAdmission() {
      return handle.ledger.transaction(async tx => {
        const current = await requireOwner(tx, fence)
        const raw = await tx.get<unknown>(WORKSPACE_OWNERSHIP_BINDING_KEY)
        const binding = parseBinding(raw)
        const turn = binding && binding.generation === fence.generation && binding.ownerNonce === fence.ownerNonce
          ? { sessionID: binding.sessionID, turnID: binding.turnID, operationID: binding.operationID }
          : undefined
        return {
          schemaVersion: WORKSPACE_OWNERSHIP_SCHEMA_VERSION,
          kind: "standalone-workspace-ownership",
          generation: current.generation,
          ownerNonce: current.ownerNonce,
          state: current.state,
          ...(turn ? { turn } : {}),
        }
      })
    },
    async bindTurn(value) {
      const turn = checkedTurn(value)
      return handle.ledger.transaction(async tx => {
        const current = await requireOwner(tx, fence)
        if (current.state !== "active") throw new Error("workspace closing")
        const binding = parseBinding(await tx.get<unknown>(WORKSPACE_OWNERSHIP_BINDING_KEY))
        if (binding && binding.generation === fence.generation && binding.ownerNonce === fence.ownerNonce && sameTurn(binding, turn)) {
          return binding
        }
        const next: WorkspaceOwnershipBinding = {
          schemaVersion: WORKSPACE_OWNERSHIP_SCHEMA_VERSION,
          generation: fence.generation,
          ownerNonce: fence.ownerNonce,
          ...turn,
          boundAt: now(),
        }
        await tx.put(WORKSPACE_OWNERSHIP_BINDING_KEY, next)
        return next
      })
    },
    effect<T>(run: (tx: Tx) => Promise<T>, turn?: WorkspaceOwnershipTurn) {
      return handle.effect(async tx => {
        await requireBinding(tx, fence, turn)
        return run(tx)
      })
    },
    read<T>(run: (tx: Pick<Tx, "get" | "list">) => Promise<T>, turn?: WorkspaceOwnershipTurn) {
      return handle.ledger.transaction(async tx => {
        await requireBinding(tx, fence, turn)
        return run(tx)
      })
    },
    guardWorkspace(workspace: WorkspaceFetch, turn?: WorkspaceOwnershipTurn): WorkspaceFetch {
      const expected = turn ? checkedTurn(turn) : undefined
      return {
        async fetch(request: Request): Promise<Response> {
          const route = routeName(request)
          if (READ_ONLY_ROUTES.has(route)) {
            return handle.ledger.transaction(async tx => {
              await requireBinding(tx, fence, expected)
              return workspace.fetch(request)
            })
          }
          return handle.effect(async tx => {
            await requireBinding(tx, fence, expected)
            return workspace.fetch(request)
          })
        },
      }
    },
    dispose: () => handle.dispose(),
  }
  return ownership
}

export type StandaloneWorkspaceOwnershipGate = {
  assertBound(turn: WorkspaceOwnershipTurn): Promise<void>
  sameTurn: typeof sameTurn
  acquire(): Promise<StandaloneWorkspaceOwnership>
  bind(turn: WorkspaceOwnershipTurn): Promise<WorkspaceOwnershipBinding>
  dispose(): Promise<"draining" | "released" | undefined>
  current(): StandaloneWorkspaceOwnership | undefined
}

/** Lazy ownership gate for the standalone admission host: acquire on admission or
 * tool dispatch, drain/dispose on stop, and never expose a handle after retire. */
export function createStandaloneWorkspaceOwnershipGate(
  store: WorkspaceLifecycleStore,
  options: { disconnect?: () => void; closed?: () => boolean; now?: () => number } = {},
): StandaloneWorkspaceOwnershipGate {
  let active: StandaloneWorkspaceOwnership | undefined
  let opening: Promise<StandaloneWorkspaceOwnership> | undefined

  async function acquire(): Promise<StandaloneWorkspaceOwnership> {
    if (active) return active
    if (opening) return opening
    if (options.closed?.()) throw new Error("Standalone conversation is closed")
    const task = openStandaloneWorkspaceOwnership(store, options).then(async ownership => {
      if (options.closed?.()) {
        await ownership.dispose()
        throw new Error("Standalone conversation is closed")
      }
      active = ownership
      return ownership
    })
    opening = task
    const clear = () => { if (opening === task) opening = undefined }
    void task.then(clear, clear)
    return task
  }

  return {
    acquire,
    sameTurn,
    async assertBound(turn) {
      const admission = await active?.readAdmission()
      if (admission?.state !== "active" || !admission.turn || !sameTurn(admission.turn, turn)) {
        throw new WorkspaceOwnershipBindingError()
      }
    },
    async bind(turn) { return (await acquire()).bindTurn(turn) },
    async dispose() {
      const pending = opening
      if (pending) await pending.catch(() => undefined)
      const ownership = active
      active = undefined
      opening = undefined
      return ownership ? ownership.dispose() : undefined
    },
    current: () => active,
  }
}
