/** Legacy alarm migration record. The guard runs in blood/backend/job_state.blood. */
import { workBackend as backend } from "../blood/api-work"
import { isWorkspaceLifecycleMetadata } from "../workspace-profile"

export interface LegacyAlarmMigration {
  version: 1
  dueAt: number | null
  scheduled: boolean
  consumed: boolean
}

export const LEGACY_ALARM_MIGRATION_KEY = "lifecycleLegacyAlarmMigration"

export function isFreshLegacyAlarmMigration(value: unknown): value is LegacyAlarmMigration {
  return backend.isFreshLegacyAlarmMigration(value)
}

/** Agents 0.37.1 persists its root schema version even before any user work.
 * Additional capabilities or versions need separate compatibility review. */
function isAgentsRootSchema(key: string, value: unknown): boolean {
  if (key !== "cf_agents:schema_versions" || !value || typeof value !== "object" || Array.isArray(value)) return false
  return Object.keys(value).length === 1 && Object.hasOwn(value, "") && (value as Record<string, unknown>)[""] === 1
}

export function isFreshLifecycleMetadata(key: string, value: unknown): boolean {
  return isAgentsRootSchema(key, value) || isWorkspaceLifecycleMetadata(key, value)
}
