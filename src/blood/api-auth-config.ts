import { bool, callOut, wasm, writeText } from "./runtime.js"

interface AuthPlans {
  signup: ("enabled" | "sender" | "from")[]
  configured: ("database" | "origin" | "secret" | "length" | "trusted")[]
  public: { slack: ("client" | "redirect")[]; signup: ("signup" | "configured")[] }
  disabled: string
  method: string
  failure: { body: { error: string }; init: ResponseInit }
  success: ResponseInit
}

export const authPlans = JSON.parse(callOut(wasm.auth_config_plans)) as AuthPlans
export const secretLengthAccepted = (units: number) => bool(wasm.auth_config_length(units))

export function localAuthOrigin(url: URL): boolean {
  const { pointer, length } = writeText(url.hostname)
  return bool(wasm.auth_local_origin(Number(url.protocol === "http:"), pointer, length))
}
