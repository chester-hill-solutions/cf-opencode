import { bool, callJson, callOut, wasm, writePair, writeText } from "./runtime.js"

export interface WorkspaceRevisionReviewJson {
  bindingID: string
  base: string
  commit: string
  tree: string
  remoteHead: string | null
}

export type WorkspaceRevisionSubmitPlanJson =
  | {
    action: "reply"
    status: number
    error: string
    code: string
    cacheControl: string
    key: null
    review: null
    prompt: ""
    digestText: ""
  }
  | {
    action: "proceed"
    status: 0
    error: ""
    code: ""
    cacheControl: string
    key: unknown
    review: WorkspaceRevisionReviewJson
    prompt: string
    digestText: string
  }

export type WorkspaceRevisionSessionPlanJson =
  | {
    action: "reply"
    status: number
    error: string
    code: string
    cacheControl: string
    sessionID: null
  }
  | {
    action: "continue"
    status: 0
    error: ""
    code: ""
    cacheControl: string
    sessionID: string
  }

export type WorkspaceRevisionReceiptActionJson = "conflict" | "accepted" | "refused" | "queue_refusal"

export interface WorkspaceRevisionReceiptPlanJson {
  action: WorkspaceRevisionReceiptActionJson
  status: number
  error: string
  code: string
  cacheControl: string
}

export type WorkspaceRevisionGateCodeJson =
  | "WORKSPACE_REVISION_SESSION_CHANGED"
  | "WORKSPACE_REVISION_BINDING_CHANGED"
  | "WORKSPACE_REVISION_CHECKOUT_UNVERIFIED"
  | "WORKSPACE_REVISION_CHECKOUT_CHANGED"
  | "WORKSPACE_REVISION_REMOTE_CHANGED"

export type WorkspaceRevisionGateJson =
  | { action: "continue"; code: "" }
  | { action: "block"; code: WorkspaceRevisionGateCodeJson }

export interface RevisionSnapshotIdentity {
  algorithm: "SHA-1" | "SHA-256"
  prefix: string
  suffix: string
  schemaVersion: 1
  mode: "committed_only"
  worktreeChanges: "unverified"
  fields: string[]
}

export interface RevisionSnapshotNode {
  files: number[]
  directories: number[]
  entries: { header: string; directory: boolean; slot: number }[]
}

export const workspaceRevisionBackend = {
  revisionSnapshotPath(path: string): boolean {
    const { pointer, length } = writeText(path)
    return bool(wasm.revision_snapshot_path(pointer, length))
  },
  revisionSnapshotMode(mode: number): boolean {
    return bool(wasm.revision_snapshot_mode(mode))
  },
  revisionSnapshotSize(size: number, total: number): boolean {
    return bool(wasm.revision_snapshot_size(size, total))
  },
  revisionSnapshotCount(count: number): boolean {
    return bool(wasm.revision_snapshot_count(count))
  },
  revisionSnapshotOrder(ids: string[]): string[] {
    return callJson(ids, wasm.revision_snapshot_order)
  },
  revisionSnapshotObject(size: number, present: boolean, same: boolean): boolean {
    return bool(wasm.revision_snapshot_object(size, present ? (same ? 1 : -1) : 0))
  },
  revisionSnapshotIdentity(parent: string, width: number, revision: string): RevisionSnapshotIdentity | null {
    const text = `${parent}`
    if (typeof parent !== "string" || typeof revision !== "string") {
      const { pointer, length } = writeText(text)
      if (!wasm.revision_snapshot_parent(pointer, length, width) || parent.length !== width) return null
    }
    const pair = writePair(text, `${revision}`)
    return JSON.parse(callOut((o, l) => wasm.revision_snapshot_identity(
      pair.firstPointer, pair.firstLength, width, pair.secondPointer, pair.secondLength, o, l,
    ))) as RevisionSnapshotIdentity | null
  },
  revisionSnapshotTree(files: { path: string; mode: number }[]): RevisionSnapshotNode[] | null {
    return callJson(files, wasm.revision_snapshot_tree)
  },
  workspaceRevisionSubmitPlan(input: {
    text: string
    key?: unknown
    replaceQueue?: unknown
    delivery?: unknown
    user?: unknown
    revision?: unknown
  }): WorkspaceRevisionSubmitPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_revision_submit_plan(p, l, o, ol))
  },
  workspaceRevisionSessionPlan(input: { sessionID?: unknown }): WorkspaceRevisionSessionPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_revision_session_plan(p, l, o, ol))
  },
  workspaceRevisionReceiptPlan(input: {
    kind?: unknown
    duplicate?: unknown
    turn?: unknown
  }): WorkspaceRevisionReceiptPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_revision_receipt_plan(p, l, o, ol))
  },
  workspaceRevisionBindingGate(input: { state: unknown; revision: unknown }): WorkspaceRevisionGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_revision_binding_gate(p, l, o, ol))
  },
  workspaceRevisionCheckoutGate(input: { head: unknown; revision: unknown }): WorkspaceRevisionGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_revision_checkout_gate(p, l, o, ol))
  },
  workspaceRevisionRemoteGate(input: {
    remote: unknown
    remotePresent: boolean
    revision: unknown
  }): WorkspaceRevisionGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_revision_remote_gate(p, l, o, ol))
  },
}
