export interface SettingsRetentionWasmExports {
  settings_retention_scans(out: number, length: number): number
  settings_retention_cutoff(now: number): number
  settings_retention_date(day: number, length: number, cutoff: number, cutoffLength: number, source: number): 0 | 1 | 2
  settings_oauth_deadline(now: number): number
  settings_oauth_expiry(remaining: number): -1 | 0 | 1
}
