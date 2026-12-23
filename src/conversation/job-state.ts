/** Legacy alarm migration record. The guard runs in blood/backend/job_state.blood. */
import { backend } from "../blood/backend"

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
