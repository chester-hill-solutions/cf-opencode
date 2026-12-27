/**
 * Workspace lifecycle records. Parsing, exact key validation, control-event
 * key encoding and metadata classification run in
 * blood/backend/workspace_profile.blood.
 */
import { workBackend as backend } from "./blood/api-work"

export interface WorkspaceProfile {
  schemaVersion: 1
  profileID: string
  revision: number
  retention: "persistent" | "disposable"
  name: string | null
  status: "active" | "discarding"
}
export interface WorkspaceDiscardRecord {
  schemaVersion: 1
  requestID: string
  expectedProfileID: string
  expectedRevision: number
  status: "prepared" | "pending" | "complete"
  createdAt: number
  completedAt: number | null
}
export const WORKSPACE_DISCARD_ALIAS_PREFIX = "workspaceLifecycle:discardAlias:"
export interface WorkspaceDiscardAliasRecord extends WorkspaceDiscardRecord { canonicalRequestID: string }
export const WORKSPACE_PROFILE_KEY = "workspaceLifecycle:profile"
export const WORKSPACE_PENDING_DISCARD_KEY = "workspaceLifecycle:pendingDiscard"
export const WORKSPACE_LEGACY_CLEANUP_KEY = "workspaceLifecycle:legacyCleanup"
export const WORKSPACE_DISCARD_PREFIX = "workspaceLifecycle:discard:"
export const WORKSPACE_UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/

export function parseWorkspaceProfile(value: unknown): WorkspaceProfile {
  const result = backend.parseWorkspaceProfile(value)
  if (!result.ok) throw new Error(result.error)
  return {
    schemaVersion: 1,
    profileID: result.profile.profileID,
    revision: result.profile.revision,
    retention: result.profile.retention,
    name: result.profile.name,
    status: result.profile.status,
  }
}

function projectDiscardRecord(record: {
  requestID: string
  expectedProfileID: string
  expectedRevision: number
  status: "prepared" | "pending" | "complete"
  createdAt: number
  completedAt: number | null
}): WorkspaceDiscardRecord {
  return {
    schemaVersion: 1,
    requestID: record.requestID,
    expectedProfileID: record.expectedProfileID,
    expectedRevision: record.expectedRevision,
    status: record.status,
    createdAt: record.createdAt,
    completedAt: record.completedAt,
  }
}

export function parseWorkspaceDiscardRecord(value: unknown): WorkspaceDiscardRecord {
  const result = backend.parseWorkspaceDiscardRecord(value)
  if (!result.ok) throw new Error(result.error)
  return projectDiscardRecord(result.record)
}

export function parseWorkspaceDiscardAlias(value: unknown): WorkspaceDiscardAliasRecord {
  const result = backend.parseWorkspaceDiscardAlias(value)
  if (!result.ok) throw new Error(result.error)
  return { ...projectDiscardRecord(result.record), canonicalRequestID: result.record.canonicalRequestID }
}

/** Validated preferences, inert requests and retained control identities do not imply runtime history. */
export function isWorkspaceLifecycleMetadata(key: string, value: unknown): boolean {
  return backend.isWorkspaceLifecycleMetadata(key, value)
}

export const WORKSPACE_CONTROL_EVENT_PREFIX = "workspaceLifecycle:controlEvent:"
export interface WorkspaceControlEvent { schemaVersion: 1; eventID: string; at: number }

export function workspaceControlEventKey(eventID: string): string {
  const key = backend.workspaceControlEventKey(eventID)
  if (key === undefined) throw new Error("Invalid workspace event identity")
  return key
}

export function parseWorkspaceControlEvent(value: unknown): WorkspaceControlEvent {
  const result = backend.parseWorkspaceControlEvent(value)
  if (!result.ok) throw new Error(result.error)
  return { schemaVersion: 1, eventID: result.event.eventID, at: result.event.at }
}
