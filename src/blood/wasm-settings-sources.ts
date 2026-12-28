export interface SettingsSourcesWasmExports {
  settings_source_plan(out: number, outLength: number): number
  settings_source_key(key: number, keyLength: number, owner: number, ownerLength: number,
    session: number, sessionLength: number, out: number, outLength: number): number
  settings_source_date(input: number, length: number): number
  settings_source_id(input: number, length: number): number
  settings_source_amounts(cost: number, input: number, output: number): number
}
