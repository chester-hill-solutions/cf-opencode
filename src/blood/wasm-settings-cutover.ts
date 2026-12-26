export interface SettingsCutoverWasmExports {
  settings_cutover_policy(out: number, length: number): number
  settings_cancel_cost(value: number): number
  settings_cancel_effect(present: number, valid: number, count: number, out: number, length: number): number
}
