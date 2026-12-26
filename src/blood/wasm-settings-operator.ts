export interface SettingsOperatorWasmExports {
  settings_operator_policy(out: number, length: number): number
  settings_operator_replay(byOwner: number, sameDigest: number, out: number, length: number): number
  settings_operator_day(legacy: number, reserved: number): -1 | 0 | 1
  settings_operator_finite(cost: number, input: number, output: number): number
}
