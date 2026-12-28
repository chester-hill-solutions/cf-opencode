/** Wasm export signatures for webhook-settings decision methods. */
export interface WebhookSettingsWasmExports {
  webhook_settings_map_data(input: number, length: number, out: number, outLength: number): number
  webhook_settings_manage(input: number, length: number, out: number, outLength: number): number
  webhook_settings_apply(input: number, length: number, out: number, outLength: number): number
}
