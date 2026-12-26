// Compatibility wrapper for existing joined fixture imports. The shared #485
// lifecycle adapter lives in scripts/standalone-workspace-lifecycle.ts; the
// legacy fixture workspace-lifetime.ts remains untouched for its recorded hash.
export {
  acquireWorkspaceLifecycle as acquireLedgerWorkspace,
  bindWorkspaceLifecycle as bindLedgerWorkspace,
  WORKSPACE_LIFECYCLE_OWNER_KEY as ownerKey,
} from "../../../scripts/standalone-workspace-lifecycle"
export type {
  WorkspaceLifecycleOwner as LedgerWorkspaceOwner,
  WorkspaceLifecycleStore,
  WorkspaceLifecycleHandle,
} from "../../../scripts/standalone-workspace-lifecycle"
