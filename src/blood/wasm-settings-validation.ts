export interface SettingsValidationWasmExports {
  settings_oauth_effect(consume: number, present: number): 0 | 1 | 2
  settings_validation(out: number, length: number): number
  settings_id(units: number, nonblank: number): number
  settings_sequence(safe: number, negative: number): number
  settings_reconcile(parsed: number, verified: number): 0 | 1 | 2
  settings_owner(acquire: number, occupied: number, matches: number): 0 | 1 | 2 | 3 | 4
  settings_secret(put: number, key: number, text: number): number
  settings_combined_rules(count: number): number
  settings_rules_error(out: number, length: number): number
}
